import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import type { MessageDto, MessageMediaDto, MessageVia } from "@/lib/types";
import type { MessageDetails } from "@/lib/instagram/types";
import { isTeamMessage } from "@/lib/agent-presence";
import { publish } from "@/server/events/bus";
import { notifyInboundMessage } from "@/server/push/events";
import { getCredentialsByPhoneNumberId } from "@/server/whatsapp/credentials";
import type { WebhookMessage, WebhookValue } from "@/server/inbox/webhook";
import { planInboundMedia, reactionSnippet } from "@/lib/inbound-media";
import type { SharedContact } from "@/lib/contact-card";
import { contactsOf } from "@/lib/history-import";
import { scoped } from "@/lib/db/tenant";
import { mediaLabel } from "@/components/inbox/helpers";
import { processInboundMedia, type InboundMediaSource } from "@/server/inbox/media";
import { applyStatusUpdate } from "@/server/inbox/status";
import { onLeadActivity } from "@/server/inbox/lead-activity";
import { isWindowOpen } from "@/server/inbox/window";
import {
  isOptOutMessage,
  onInboundSideEffects,
} from "@/server/inbox/side-effects";
import { maybeRunAgentTurn } from "@/server/ai/trigger";
import { parseWhatsAppReferral, type WhatsAppReferral } from "@/lib/whatsapp-ad-origin";
import { applyWhatsAppAdOrigin } from "@/server/inbox/ad-origin";
import { applyOriginRules, tagMetaAdContact } from "@/server/contact-origin";
import { inBackground as inBackgroundAttention, openWaitForInbound } from "@/server/attention/waits";

/** Tipos de contenido soportados; el resto se ignora sin error. */
const SUPPORTED_TYPES = new Set([
  "text",
  "image",
  "audio",
  "video",
  "document",
  "sticker",
  "location",
  "contacts",
]);

export async function getOrCreateContact(
  organizationId: string,
  phone: string,
  name?: string | null,
  /**
   * 055: el nombre es el del PERFIL de WhatsApp (nadie del negocio lo eligió):
   * con «Agendar contactos automáticamente» apagado el contacto nuevo nace
   * con su número. La agenda del celular (017) no lo pasa: es del negocio.
   */
  opts: { fromProfile?: boolean } = {}
) {
  const db = getDb();
  const given = name?.trim() || phone;
  const inserted = await db
    .insert(schema.contact)
    .values({
      id: newId("contact"),
      organizationId,
      phone,
      // Se lee en el mismo INSERT: sin perfil del agente, como siempre.
      name:
        opts.fromProfile && given !== phone
          ? sql`case when coalesce((select ${schema.agentProfile.autoSaveContactNames} from ${schema.agentProfile} where ${schema.agentProfile.organizationId} = ${organizationId} limit 1), true) then ${given}::text else ${phone}::text end`
          : given,
    })
    .onConflictDoNothing({
      target: [schema.contact.organizationId, schema.contact.phone],
    })
    .returning();
  if (inserted[0]) return { contact: inserted[0], isNew: true };

  const rows = await db
    .select()
    .from(schema.contact)
    .where(
      and(
        eq(schema.contact.organizationId, organizationId),
        eq(schema.contact.phone, phone)
      )
    )
    .limit(1);
  const existing = rows[0];
  if (!existing) throw new Error("contacto no encontrado tras upsert");

  // Reactivar si estaba archivado (el nombre editado por el operador se respeta).
  if (existing.archivedAt) {
    await db
      .update(schema.contact)
      .set({ archivedAt: null, updatedAt: new Date() })
      .where(eq(schema.contact.id, existing.id));
    existing.archivedAt = null;
  }
  return { contact: existing, isNew: false };
}

export async function getOrCreateConversation(
  organizationId: string,
  contactId: string,
  /** 023: el canal de una conversación NUEVA. La existente conserva el suyo. */
  kind: "whatsapp" | "instagram" = "whatsapp"
) {
  const db = getDb();
  const inserted = await db
    .insert(schema.conversation)
    .values({
      id: newId("conversation"),
      organizationId,
      contactId,
      kind,
      // Modo de prueba del agente: con `agent_scope = 'selected'` la
      // conversación NUEVA nace con la IA apagada (el equipo la prende chat
      // por chat). Se lee en el mismo INSERT: sin perfil, prendida como
      // siempre. La existente conserva su valor (va por el conflicto).
      aiEnabled: sql`coalesce((select ${schema.agentProfile.agentScope} <> 'selected' from ${schema.agentProfile} where ${schema.agentProfile.organizationId} = ${organizationId} limit 1), true)`,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];

  const rows = await db
    .select()
    .from(schema.conversation)
    .where(
      and(
        eq(schema.conversation.organizationId, organizationId),
        eq(schema.conversation.contactId, contactId),
        eq(schema.conversation.isTest, false)
      )
    )
    .limit(1);
  const existing = rows[0];
  if (!existing) throw new Error("conversación no encontrada tras upsert");
  return existing;
}

/**
 * Procesa el `value` de un cambio `messages` del webhook: mensajes entrantes
 * (idempotentes por wa_message_id) y actualizaciones de estado.
 */
export async function processMessagesValue(value: WebhookValue): Promise<void> {
  const phoneNumberId = value.metadata?.phone_number_id;
  if (!phoneNumberId) return;

  const credentials = await getCredentialsByPhoneNumberId(phoneNumberId);
  if (!credentials) {
    // Caso típico: webhook/override configurado ANTES de guardar la conexión
    // en el wizard — el evento llega pero no hay a qué organización enrutarlo.
    console.warn(
      `[webhook] evento para phone_number_id desconocido (${phoneNumberId}): ` +
        "guarda la conexión en Configuración → WhatsApp para recibir mensajes"
    );
    return;
  }

  const organizationId = credentials.organizationId;

  for (const status of value.statuses ?? []) {
    await applyStatusUpdate(organizationId, status);
  }

  for (const msg of value.messages ?? []) {
    // 038: la reacción del cliente (👍 a un mensaje) queda en el hilo como
    // nota; CRM-5: además despierta al agente (si la ventana está abierta).
    if (msg.type === "reaction") {
      await ingestWhatsAppReaction(organizationId, msg);
      continue;
    }
    if (!SUPPORTED_TYPES.has(msg.type)) continue; // el resto: ignorar
    const profileName = value.contacts?.find(
      (c) => c.wa_id === msg.from
    )?.profile?.name;
    const attachment = attachmentOf(msg);
    await ingestInboundMessage({
      organizationId,
      from: msg.from,
      profileName: profileName ?? null,
      waMessageId: msg.id,
      type: msg.type,
      // 020: el epígrafe de una imagen o el nombre de un documento SON del
      // cliente; van a `text` como cualquier mensaje escrito.
      text: msg.text?.body ?? attachment?.caption ?? attachment?.filename ?? null,
      mediaId: attachment?.id ?? null,
      mediaMime: attachment?.mime_type ?? null,
      mediaFileName: attachment?.filename ?? null,
      // 054: la tarjeta de contacto que compartió (nombre y teléfonos).
      contacts: contactsOf(msg) ?? null,
      timestamp: msg.timestamp,
      // 035: llegó tocando un anuncio Click-to-WhatsApp. Ilegible → null y el
      // mensaje entra igual.
      referral: msg.referral === undefined ? null : parseWhatsAppReferral(msg.referral),
    });
  }
}

/**
 * 038: reacción de WhatsApp. Sin emoji = la quitó (no genera nada, como en
 * Instagram). Solo sobre una conversación que ya existe: no se crea un
 * contacto por una reacción.
 */
async function ingestWhatsAppReaction(organizationId: string, msg: WebhookMessage): Promise<void> {
  const emoji = msg.reaction?.emoji?.trim();
  if (!emoji) return;
  const rows = await getDb()
    .select({ id: schema.conversation.id, lastInboundAt: schema.conversation.lastInboundAt })
    .from(schema.conversation)
    .innerJoin(schema.contact, eq(schema.contact.id, schema.conversation.contactId))
    .where(
      scoped(
        schema.conversation.organizationId,
        organizationId,
        eq(schema.contact.phone, msg.from),
        eq(schema.conversation.kind, "whatsapp"),
        eq(schema.conversation.isTest, false)
      )
    )
    .limit(1);
  const conversation = rows[0];
  if (!conversation) return;
  await recordCustomerReaction({
    organizationId,
    conversationId: conversation.id,
    providerMessageId: msg.id,
    emoji,
    reactedProviderMessageId: msg.reaction?.message_id ?? null,
    at: toDate(msg.timestamp),
    lastInboundAt: conversation.lastInboundAt,
  });
}

/**
 * 038, COMÚN a WhatsApp e Instagram (023): la reacción del cliente queda
 * como nota en el hilo (tipo `reaction`) con el comienzo del mensaje al que
 * reaccionó. Sin no leídos, sin lead, sin abrir la ventana; despierta al
 * agente como un mensaje (CRM-5) si la ventana está abierta.
 * Idempotente por el id del proveedor.
 */
export async function recordCustomerReaction(input: {
  organizationId: string;
  conversationId: string;
  providerMessageId: string;
  emoji: string;
  /** wamid (WhatsApp) o mid (Instagram) del mensaje reaccionado. */
  reactedProviderMessageId: string | null;
  at: Date;
  lastInboundAt: Date | null;
  /** CRM-5: Instagram `standby` (otra app maneja el hilo): se guarda marcada; el agente no envía y deja la línea «standby». */
  standby?: boolean;
}): Promise<void> {
  const db = getDb();
  let reactionTo: string | null = null;
  // CRM-5: la identidad del mensaje reaccionado (no solo su texto), para que
  // el agente sepa de quién era (equipo, agente, difusión) y no del «último saliente».
  let reactionToId: string | null = null;
  if (input.reactedProviderMessageId) {
    const target = await db
      .select({ id: schema.message.id, type: schema.message.type, text: schema.message.text })
      .from(schema.message)
      .where(
        scoped(
          schema.message.organizationId,
          input.organizationId,
          eq(schema.message.conversationId, input.conversationId),
          eq(schema.message.waMessageId, input.reactedProviderMessageId)
        )
      )
      .limit(1);
    const t = target[0];
    if (t) {
      reactionTo = reactionSnippet(t.text) ?? mediaLabel(t.type);
      reactionToId = t.id;
    }
  }
  const inserted = await db
    .insert(schema.message)
    .values({
      id: newId("message"),
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      waMessageId: input.providerMessageId,
      direction: "in",
      type: "reaction",
      text: input.emoji,
      status: "delivered",
      details:
        reactionTo || input.standby
          ? {
              ...(reactionTo ? { reactionTo } : {}),
              ...(reactionToId ? { reactionToId } : {}),
              ...(input.standby ? { standby: true } : {}),
            }
          : null,
      waTimestamp: input.at,
    })
    .onConflictDoNothing({
      target: [schema.message.organizationId, schema.message.waMessageId],
    })
    .returning();
  const message = inserted[0];
  if (!message) return;
  publish(input.organizationId, {
    type: "message.new",
    data: { conversationId: input.conversationId, message: serializeMessage(message) },
  });
  // CRM-5: la reacción no actualiza `lastInboundAt` (no cuenta como mensaje
  // para la ventana); con la ventana cerrada no se despierta al agente, así
  // un 👍 no provoca un handoff «ventana».
  // Standby (Instagram, otra app maneja el hilo): el turno corre igual para
  // dejar su traza — el pipeline lo corta antes de enviar y registra «standby».
  if (isWindowOpen(input.lastInboundAt)) {
    await maybeRunAgentTurn(input.organizationId, input.conversationId);
  }
}

/**
 * 039: ¿la empresa activó «Ver los videos del cliente»? Solo con el agente
 * prendido: con el agente apagado nadie va a usar la lectura y cada video
 * cuesta muchos tokens. Ante un error, no se mira (se guarda igual).
 */
async function agentReadsVideos(organizationId: string): Promise<boolean> {
  try {
    const rows = await getDb()
      .select({ enabled: schema.agentProfile.enabled, readVideos: schema.agentProfile.readVideos })
      .from(schema.agentProfile)
      .where(scoped(schema.agentProfile.organizationId, organizationId))
      .limit(1);
    return Boolean(rows[0]?.enabled && rows[0].readVideos);
  } catch {
    return false;
  }
}

/** El sobre del adjunto vive en una clave distinta según el tipo. */
function attachmentOf(msg: WebhookMessage) {
  return msg.image ?? msg.audio ?? msg.video ?? msg.document ?? msg.sticker ?? null;
}

export async function ingestInboundMessage(input: {
  organizationId: string;
  from: string;
  profileName: string | null;
  waMessageId: string;
  type: string;
  text: string | null;
  /** 020: id del binario en Meta, cuando el mensaje trae adjunto. */
  mediaId?: string | null;
  mediaMime?: string | null;
  /** 026: nombre original de un documento. */
  mediaFileName?: string | null;
  /** 054: tarjetas de contacto de un mensaje `contacts` (ya saneadas). */
  contacts?: SharedContact[] | null;
  timestamp: string;
  /** 035: el anuncio Click-to-WhatsApp que trajo a la persona (ya validado). */
  referral?: WhatsAppReferral | null;
}): Promise<void> {
  const { organizationId } = input;

  const { contact } = await getOrCreateContact(
    organizationId,
    input.from,
    input.profileName,
    { fromProfile: true }
  );
  const conversation = await getOrCreateConversation(
    organizationId,
    contact.id
  );

  // 035: origen + etiqueta ANTES del mensaje, como Instagram (030): así el
  // turno del agente que dispara este mensaje ya ve de qué anuncio llegó.
  // Un fallo acá jamás bloquea la ingesta.
  const at = toDate(input.timestamp);
  if (input.referral) {
    const applied = await applyWhatsAppAdOrigin({
      organizationId,
      conversation,
      referral: input.referral,
      at,
    }).catch((err) => {
      console.warn(
        "[webhook] no se pudo registrar el origen del anuncio:",
        err instanceof Error ? err.message : err
      );
      return null;
    });
    // 043: el contacto se lleva `meta-ads-AAAA-MM` y la etiqueta del
    // anuncio (las campañas eligen por etiquetas del CONTACTO). Solo si el
    // origen se aplicó: una reentrega o un clic viejo no tocan nada.
    if (applied) {
      await tagMetaAdContact({
        organizationId,
        contactId: contact.id,
        at: new Date(applied.origin.at),
        adTag: applied.adTag,
      }).catch((err) =>
        console.warn(
          "[webhook] no se pudo etiquetar el contacto del anuncio:",
          err instanceof Error ? err.message : err
        )
      );
    }
  }

  // 043: reglas por frase de la empresa sobre el mensaje que abre la charla
  // (Google Ads, QR, bio…: lo que no trae `referral`). Jamás bloquea.
  if (!conversation.isTest) {
    await applyOriginRules({
      organizationId,
      contactId: contact.id,
      previousInboundAt: conversation.lastInboundAt,
      text: input.text,
      at,
    }).catch((err) =>
      console.warn(
        "[webhook] no se pudieron aplicar las reglas de origen:",
        err instanceof Error ? err.message : err
      )
    );
  }

  await ingestInboundCore({
    organizationId,
    contact,
    conversation,
    providerMessageId: input.waMessageId,
    type: input.type,
    text: input.text,
    media: input.mediaId
      ? {
          source: { kind: "wa", mediaId: input.mediaId },
          mime: input.mediaMime ?? null,
          fileName: input.mediaFileName ?? null,
        }
      : null,
    at,
    details: input.contacts?.length ? { contacts: input.contacts } : null,
  });
}

/**
 * Núcleo COMÚN de la ingesta de un mensaje entrante, sea de WhatsApp o de
 * Instagram (023): dedup por id del proveedor POR TENANT, marcas de la
 * conversación, lead, consentimiento/baja, SSE, push, adjunto y turno del
 * agente. El llamador ya resolvió contacto y conversación de su canal.
 */
export async function ingestInboundCore(input: {
  organizationId: string;
  contact: { id: string; name: string };
  conversation: typeof schema.conversation.$inferSelect;
  /** `wa_message_id` en WhatsApp, `mid` en Instagram. */
  providerMessageId: string;
  type: string;
  text: string | null;
  media: { source: InboundMediaSource; mime: string | null; fileName?: string | null } | null;
  at: Date;
  /** 030: lo estructurado de Instagram (historia, standby…). */
  details?: MessageDetails | null;
  /**
   * 030: no despertar al agente con este mensaje. Lo usa Instagram cuando
   * otra app maneja el hilo (`standby`) o cuando sale el seguimiento
   * determinístico de una regla de comentarios.
   */
  skipAgent?: boolean;
}): Promise<typeof schema.message.$inferSelect | null> {
  const db = getDb();
  const { organizationId, contact, conversation } = input;

  const waTimestamp = input.at;

  // 020: qué hacer con el adjunto. `process` nace `pending` y retiene el
  // turno del agente hasta que el binario esté resuelto (D5).
  const mediaRef =
    input.media?.source.kind === "wa"
      ? input.media.source.mediaId
      : input.media?.source.kind === "url"
        ? input.media.source.url
        : null;
  // 027: MIME y nombre deciden si un documento es un PDF que se lee.
  const plan = planInboundMedia(input.type, mediaRef, {
    mime: input.media?.mime ?? null,
    fileName: input.media?.fileName ?? null,
    // 039: la consulta solo corre para videos (el resto no la necesita).
    readVideos:
      input.type === "video" && mediaRef && !conversation.isTest
        ? await agentReadsVideos(organizationId)
        : false,
  });

  // Idempotencia dura POR TENANT: mismo (organization_id, wa_message_id) →
  // sin efectos adicionales. El scope evita que un wamid de la org A condicione
  // la ingesta de la org B (US2, mismo contrato que applyStatusUpdate).
  const inserted = await db
    .insert(schema.message)
    .values({
      id: newId("message"),
      organizationId,
      conversationId: conversation.id,
      waMessageId: input.providerMessageId,
      direction: "in",
      type: input.type,
      text: input.text,
      status: "delivered",
      mediaState: plan.kind === "process" || plan.kind === "store" ? "pending" : null,
      details:
        plan.kind === "process" && plan.type === "video"
          ? { ...(input.details ?? {}), videoRead: true }
          : plan.kind === "store"
            ? { ...(input.details ?? {}), storeOnly: true }
            : (input.details ?? null),
      waTimestamp,
    })
    .onConflictDoNothing({
      target: [schema.message.organizationId, schema.message.waMessageId],
    })
    .returning();
  const message = inserted[0];
  if (!message) return null; // duplicado

  await db
    .update(schema.conversation)
    .set({
      lastInboundAt: waTimestamp,
      lastMessageAt: waTimestamp,
      unreadCount: sql`${schema.conversation.unreadCount} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(schema.conversation.id, conversation.id));

  await onLeadActivity(organizationId, contact.id, waTimestamp, { conversationId: conversation.id });

  // 004: consentimiento inbound + baja automática + "respondió" de campañas
  // (post-gate de dedup: exactamente una vez por wamid).
  await onInboundSideEffects({
    organizationId,
    contactId: contact.id,
    messageType: input.type,
    text: input.text,
    at: waTimestamp,
  });

  publish(organizationId, {
    type: "message.new",
    data: { conversationId: conversation.id, message: serializeMessage(message) },
  });
  publish(organizationId, {
    type: "conversation.updated",
    data: { conversation: { id: conversation.id } },
  });

  // 013 (FR-005): push a los dispositivos de la empresa, en segundo plano;
  // un fallo del push jamás afecta la ingesta.
  notifyInboundMessage({
    organizationId,
    conversation: {
      id: conversation.id,
      isTest: conversation.isTest,
      aiEnabled: conversation.aiEnabled,
      handoffAt: conversation.handoffAt,
    },
    contactName: contact.name,
    message: { type: message.type, text: message.text },
  });

  // 048: ¿el cliente quedó esperando a una persona? En segundo plano: jamás
  // demora ni tumba la ingesta.
  if (!conversation.isTest) {
    inBackgroundAttention("apertura en la ingesta", () =>
      openWaitForInbound({
        organizationId,
        conversationId: conversation.id,
        message: {
          id: message.id,
          direction: message.direction,
          type: message.type,
          createdAt: message.createdAt,
        },
      })
    );
  }

  // 011 (FR-007): el mensaje de baja no merece respuesta del agente — el
  // side-effect ya marcó la baja; responder sería insistirle a quien pidió
  // no recibir más.
  if (isOptOutMessage(input.type, input.text)) return message;

  // 020 (D5): con un adjunto procesable el turno NO sale acá. Lo dispara
  // `processInboundMedia` cuando el binario está resuelto — listo o
  // fallido. Si saliera ahora, el agente contestaría el mensaje anterior:
  // el historial del pipeline filtra los mensajes sin texto.
  if (plan.kind === "process" && input.media) {
    void processInboundMedia({
      organizationId,
      conversationId: conversation.id,
      messageId: message.id,
      isTest: conversation.isTest,
      source: input.media.source,
      declaredMime: input.media.mime,
      fileName: input.media.fileName ?? null,
      plan,
      skipAgent: input.skipAgent,
    });
    return message;
  }

  // 026: un video o documento se baja para el equipo en segundo plano, y el
  // turno sale YA — el agente no lo lee, así que no tiene por qué esperar.
  if (plan.kind === "store" && input.media) {
    void processInboundMedia({
      organizationId,
      conversationId: conversation.id,
      messageId: message.id,
      isTest: conversation.isTest,
      source: input.media.source,
      declaredMime: input.media.mime,
      fileName: input.media.fileName ?? null,
      plan,
    });
  }

  if (input.skipAgent) return message;
  await maybeRunAgentTurn(organizationId, conversation.id);
  return message;
}

function toDate(timestamp: string): Date {
  const n = Number(timestamp);
  if (Number.isFinite(n) && n > 0) return new Date(n * 1000);
  return new Date();
}

export function serializeMessage(
  m: typeof schema.message.$inferSelect,
  /** 014: etiqueta de origen externo (nombre de la clave de API). */
  via: MessageVia | null = null,
  /** 015: nota de voz adjunta. */
  media: MessageMediaDto | null = null
): MessageDto {
  return {
    id: m.id,
    conversationId: m.conversationId,
    direction: m.direction,
    type: m.type,
    text: m.text,
    status: m.status,
    error: m.error ?? null,
    aiGenerated: m.aiGenerated,
    via,
    media,
    mediaState: m.mediaState ?? null,
    mediaSummary: m.mediaSummary ?? null,
    source: m.source ?? "cloud",
    details: m.details ?? null,
    team: isTeamMessage(m),
    sentByName: m.sentByName ?? null,
    createdAt: (m.waTimestamp ?? m.createdAt).toISOString(),
  };
}
