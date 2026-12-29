import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  IgMediaPreview,
  IgMenuItem,
  MessageDetails,
} from "../instagram/types";
import type { ConversationOrigin } from "../conversation-origin";
import type { ConversationEventDetails } from "../conversation-events";

/** bytea de Postgres (drizzle no lo trae de fábrica). Driver postgres.js:
 * escribe/lee Buffer directamente. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/* ============================================================
 * Auth (Better Auth + plugin organization)
 * ============================================================ */

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  /** Contraseña temporal vigente (FR-017): toda alta por tercero y todo
   * reset lo setean; el cambio de contraseña propio lo limpia. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /** 018: última empresa usada (se restaura al iniciar sesión si el usuario
   * sigue siendo miembro). Sin FK: si la empresa se borra, se ignora. */
  lastOrganizationId: text("last_organization_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  activeOrganizationId: text("active_organization_id"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").unique(),
  logo: text("logo"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  metadata: text("metadata"),
});

export const member = pgTable(
  "member",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
    /**
     * 048: última vez que la persona usó el CRM en esta empresa (la abre el
     * SSE, con un freno de 5 min). Solo el último momento, sin historial.
     */
    lastSeenAt: timestamp("last_seen_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  // 018: un usuario puede ser miembro de VARIAS empresas, pero una sola
  // vez de cada una (sumar una cuenta existente es idempotente).
  (t) => [uniqueIndex("member_org_user_uq").on(t.organizationId, t.userId)]
);

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at").notNull(),
  inviterId: text("inviter_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

/* ============================================================
 * Dominio (toda tabla lleva organization_id NOT NULL + índice org-first)
 * ============================================================ */

export const contact = pgTable(
  "contact",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(),
    name: text("name").notNull(),
    /**
     * 023: canal del contacto. `instagram` = cliente que escribió por
     * Instagram Direct: NO tiene teléfono; `phone` guarda el sintético
     * `ig:<IGSID>` (mismo patrón que el contacto del Entrenador) para
     * conservar el unique y a los consumidores del teléfono sin un NULL.
     * Campañas, plantillas y la API pública lo excluyen por esta columna.
     */
    channel: text("channel", { enum: ["whatsapp", "instagram"] })
      .notNull()
      .default("whatsapp"),
    /** 023: @usuario de Instagram (sin la arroba), leído del perfil. */
    igUsername: text("ig_username"),
    /**
     * 030: email que la persona dio en el chat (lo guarda el agente con la
     * regla del nombre de 021) o que cargó el equipo.
     */
    email: text("email"),
    /**
     * 030: teléfono REAL de un contacto de Instagram (su `phone` es el
     * sintético `ig:<IGSID>`). Normalizado como wa_id cuando se puede.
     */
    contactPhone: text("contact_phone"),
    /**
     * 021: cuándo una PERSONA del equipo editó el nombre a mano en el CRM.
     * NULL = nadie lo tocó, así que el nombre es el del perfil de WhatsApp
     * (lo eligió el cliente) y se puede reemplazar por uno mejor: el de la
     * agenda del celular (017) o el que el huésped dice en el chat (021).
     * Tapa un agujero de 017: `consent_source` sigue diciendo 'inbound'
     * aunque el operador haya corregido el nombre, y la sync se lo pisaba.
     */
    nameEditedAt: timestamp("name_edited_at"),
    /**
     * Quién de la cuenta le puso el nombre a mano (lo de `name_edited_at`).
     * El nombre se COPIA: la marca se sigue leyendo si la cuenta se borra.
     * NULL con `name_edited_at` = edición anterior a este registro.
     */
    nameEditedByUserId: text("name_edited_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    nameEditedByName: text("name_edited_by_name"),
    /**
     * 025: cuándo supimos que el DUEÑO ya conocía este contacto desde su
     * celular (coexistence): está en la agenda del teléfono (state sync),
     * tiene historial importado, o el dueño le escribió primero desde el
     * celular (eco). Con «Este WhatsApp también es mi número personal»
     * (`agent_profile.shared_personal_number`) el agente NO le responde:
     * son amigos, familia y conocidos del dueño, no leads nuevos.
     */
    knownFromPhoneAt: timestamp("known_from_phone_at"),
    /**
     * 043: cuándo llegó por su último origen registrado (anuncio de Meta o
     * regla por frase). Lo usa el filtro «llegaron hace al menos N días» de
     * las campañas; sin origen, cuenta la fecha de alta del contacto.
     */
    originAt: timestamp("origin_at"),
    notes: text("notes"),
    /** Etiquetas de segmentación (004): saneadas (trim, lower, únicas). */
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    /** Consentimiento (004): NULL = sin registro → inelegible para campañas.
     * `api` (014): declarado por el sistema integrador al enviar por API. */
    consentSource: text("consent_source", {
      enum: ["import", "inbound", "manual", "api"],
    }),
    consentAt: timestamp("consent_at"),
    /** Baja (004): set-si-null desde la ingesta (BAJA/STOP); excluye de todo
     * envío iniciado por la empresa. Reversión solo explícita, auditada. */
    optedOutAt: timestamp("opted_out_at"),
    /** 042: quién la puso. `agent` = la declaró el agente («no me
     * interesa»): bloquea lo que inicia la empresa pero el agente responde si
     * el cliente vuelve a escribir. NULL (filas viejas) = `keyword`. */
    optedOutSource: text("opted_out_source", { enum: ["keyword", "agent"] }),
    optOutRevertedAt: timestamp("opt_out_reverted_at"),
    optOutRevertedBy: text("opt_out_reverted_by"),
    /** Contacto del Laboratorio (004): jamás elegible para envíos reales ni
     * desarchivable; la migración marca los preexistentes por sus
     * conversaciones is_test. */
    isTest: boolean("is_test").notNull().default(false),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("contact_org_phone_uq").on(t.organizationId, t.phone),
    index("contact_org_name_idx").on(t.organizationId, t.name),
    index("contact_tags_gin_idx").using("gin", t.tags),
  ]
);

/**
 * 043: reglas por frase de la empresa. Si el mensaje con el que la persona
 * abre la charla contiene la frase, el contacto se lleva la etiqueta (con el
 * mes, salvo que la regla diga lo contrario). Sirve para lo que no trae
 * `referral`: anuncios de Google, QR, el enlace de la bio…
 */
export const contactOriginRule = pgTable(
  "contact_origin_rule",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    phrase: text("phrase").notNull(),
    tag: text("tag").notNull(),
    appendMonth: boolean("append_month").notNull().default(true),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("contact_origin_rule_org_idx").on(t.organizationId, t.createdAt)]
);

/**
 * 056: etiqueta propia por anuncio de Meta. Sin fila, el anuncio deja la
 * automática (`meta-<id>-<título>`); con fila, deja esta en su lugar.
 */
export const adTagRule = pgTable(
  "ad_tag_rule",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** `referral.source_id` de Meta (`conversation.ig_origin->>'ref'`). */
    adId: text("ad_id").notNull(),
    tag: text("tag").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ad_tag_rule_org_ad_uq").on(t.organizationId, t.adId)]
);

/**
 * 047: respuestas rápidas propias de la empresa (atajo + texto). Las crea
 * cualquiera del equipo, sin pasar por Meta; el compositor las lista con la
 * `/` junto a las plantillas aprobadas.
 */
export const quickReply = pgTable(
  "quick_reply",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    shortcut: text("shortcut").notNull(),
    body: text("body").notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("quick_reply_org_shortcut_uq").on(t.organizationId, t.shortcut)]
);

export const pipelineStage = pgTable(
  "pipeline_stage",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    /** open = etapa normal · won / lost = anclas no borrables */
    kind: text("kind", { enum: ["open", "won", "lost"] })
      .notNull()
      .default("open"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("stage_org_pos_idx").on(t.organizationId, t.position)]
);

export const lead = pgTable(
  "lead",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    stageId: text("stage_id")
      .notNull()
      .references(() => pipelineStage.id),
    position: integer("position").notNull().default(0),
    lastActivityAt: timestamp("last_activity_at"),
    /**
     * 044: pasó a perdido SOLO por días sin respuesta (la regla de la
     * empresa). Si vuelve a escribir, sale solo a «en conversación»; un
     * perdido por decisión del cliente o del equipo no. Cualquier otro
     * movimiento la limpia.
     */
    staleLostAt: timestamp("stale_lost_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("lead_contact_uq").on(t.contactId),
    index("lead_org_stage_idx").on(t.organizationId, t.stageId, t.position),
  ]
);

export const conversation = pgTable(
  "conversation",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    /** Sandbox (Laboratorio o entrenador, 015): jamás toca la API de WhatsApp. */
    isTest: boolean("is_test").notNull().default(false),
    /**
     * 015: `whatsapp` = conversación real con un contacto; `trainer` = la
     * conversación fija del dueño con su propio agente (una por empresa,
     * contacto sintético, is_test). Ramifica UI, envío y turno.
     * 023: `instagram` = conversación real por Instagram Direct.
     */
    kind: text("kind", { enum: ["whatsapp", "trainer", "instagram"] })
      .notNull()
      .default("whatsapp"),
    aiEnabled: boolean("ai_enabled").notNull().default(true),
    handoffAt: timestamp("handoff_at"),
    handoffReason: text("handoff_reason", {
      // 025: `visita` = el agente juntó un pedido de visita a una propiedad
      // y se lo pasa a una persona para que confirme el horario.
      enum: ["cliente", "modelo", "error", "ventana", "visita"],
    }),
    lastInboundAt: timestamp("last_inbound_at"),
    lastMessageAt: timestamp("last_message_at"),
    unreadCount: integer("unread_count").notNull().default(0),
    /** Etiquetas de triage de la conversación (006): saneadas como las del
     * contacto pero independientes de ellas (el contacto segmenta campañas;
     * la conversación organiza el trabajo del día). */
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    /**
     * 030: de dónde llegó la conversación de Instagram (el último origen
     * conocido): link con origen, anuncio, comentario o historia. El agente
     * lo recibe como contexto. NULL = sin origen conocido.
     * 035: también el anuncio Click-to-WhatsApp de una conversación de
     * WhatsApp (`channel: "whatsapp"`). La columna conserva el nombre de 030
     * (renombrarla pedía una migración sin beneficio); el tipo es el genérico.
     */
    igOrigin: jsonb("ig_origin").$type<ConversationOrigin>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    // Una conversación real por contacto; las de prueba no compiten.
    uniqueIndex("conversation_org_contact_real_uq")
      .on(t.organizationId, t.contactId)
      .where(sql`${t.isTest} = false`),
    // 015: una sola conversación del entrenador por empresa.
    uniqueIndex("conversation_org_trainer_uq")
      .on(t.organizationId)
      .where(sql`${t.kind} = 'trainer'`),
    index("conversation_org_last_idx").on(t.organizationId, t.lastMessageAt),
    index("conversation_tags_gin_idx").using("gin", t.tags),
  ]
);

export const message = pgTable(
  "message",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    /**
     * ID de WhatsApp — UNIQUE por (organization_id, wa_message_id): la
     * idempotencia de la ingesta es POR TENANT (US2). Con el unique global,
     * un wamid ya persistido en la org A tragaba en silencio el mensaje
     * homónimo de la org B (wa-mock, importaciones, ecos de coexistence).
     * Nullable en salientes de prueba.
     */
    waMessageId: text("wa_message_id"),
    direction: text("direction", { enum: ["in", "out"] }).notNull(),
    type: text("type").notNull().default("text"),
    /** Plantilla enviada (004): habilita el dedup de reintentos (FR-009) y
     * el tracking por campaña. Sin FK: la plantilla puede borrarse. */
    templateId: text("template_id"),
    /** Clave de API que originó el saliente (014). Sin FK: la clave revocada
     * conserva su fila y el hilo sigue mostrando «Enviado por API · nombre». */
    apiKeyId: text("api_key_id"),
    /** 017: `cloud` = Cloud API (normal); `history` = importado del historial
     * del celular (coexistence); `phone` = eco de lo que el negocio mandó
     * desde la app del celular. */
    source: text("source", { enum: ["cloud", "history", "phone"] })
      .notNull()
      .default("cloud"),
    text: text("text"),
    status: text("status", {
      enum: ["pending", "sent", "delivered", "read", "failed"],
    })
      .notNull()
      .default("pending"),
    error: text("error"),
    /**
     * 020: estado del ADJUNTO, separado del estado de entrega (`status`).
     * NULL = el mensaje no tiene adjunto que procesar. Un mensaje entrante
     * ya nace `delivered`; sin esta columna el estado de la transcripción
     * pisaba el de entrega, que leen el push, los ticks y la bandeja.
     */
    mediaState: text("media_state", { enum: ["pending", "ready", "failed"] }),
    /**
     * 020: descripción de la imagen GENERADA POR IA. Deliberadamente fuera
     * de `text`: el texto es lo que escribió (o dijo) la persona, y una
     * descripción no lo es. La transcripción de un audio SÍ va en `text`.
     */
    mediaSummary: text("media_summary"),
    /**
     * 030: lo estructurado de un mensaje de Instagram que no es texto: los
     * botones, tarjetas y respuestas rápidas de un saliente, la publicación
     * de un comentario, o de qué historia es una respuesta.
     */
    details: jsonb("details").$type<MessageDetails>(),
    aiGenerated: boolean("ai_generated").notNull().default(false),
    /**
     * 031: la persona del equipo que lo mandó desde el CRM. Junto con los
     * ecos del celular (`source` phone/history) define «el equipo está
     * atendiendo». Campañas, API, automatismos y la IA lo dejan NULL.
     */
    sentByUserId: text("sent_by_user_id").references(() => user.id, { onDelete: "set null" }),
    /**
     * 048: copia del nombre de quien lo mandó, para la firma del hilo: el
     * FK de arriba queda NULL si la cuenta se elimina (019).
     */
    sentByName: text("sent_by_name"),
    waTimestamp: timestamp("wa_timestamp"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("message_org_conv_idx").on(
      t.organizationId,
      t.conversationId,
      t.createdAt
    ),
    // Dedup de ingesta por tenant (los NULL de salientes de prueba no chocan).
    uniqueIndex("message_org_wamid_uq").on(t.organizationId, t.waMessageId),
  ]
);

/**
 * 031: lo que pasó con el agente en una conversación, para verlo en el hilo:
 * quién prendió o apagó la IA, por qué no respondió, cuándo retomó, cuándo
 * derivó y qué falló. NO es un mensaje: no cuenta como no leído, no es el
 * último mensaje de la lista ni entra al contexto del agente.
 */
export const conversationEvent = pgTable(
  "conversation_event",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: [
        "ai_toggled",
        "ai_silent",
        "ai_resumed",
        "ai_handoff",
        "ai_error",
        "ai_tool_write",
        "ai_follow_up",
        "ai_opt_out",
        // 044: el lead pasó a perdido por días sin respuesta.
        "lead_stale",
        // Cambio de nombre del contacto (equipo o agente).
        "contact_renamed",
      ],
    }).notNull(),
    reason: text("reason"),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    /** Copia del nombre: la línea se sigue leyendo si la cuenta se borra. */
    actorName: text("actor_name"),
    details: jsonb("details").$type<ConversationEventDetails>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("conversation_event_org_conv_idx").on(t.organizationId, t.conversationId, t.createdAt),
  ]
);

/**
 * 048: un cliente esperando a una PERSONA (el agente derivó o la IA está
 * apagada) y si alguien del equipo le respondió. Se abre en la ingesta o en
 * la derivación y se cierra conciliando los mensajes posteriores
 * (`src/server/attention/waits.ts`). Una sola abierta por conversación.
 */
export const attentionWait = pgTable(
  "attention_wait",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at").notNull(),
    startReason: text("start_reason", { enum: ["handoff", "ai_off"] }).notNull(),
    startMessageId: text("start_message_id").references(() => message.id, {
      onDelete: "set null",
    }),
    /** Monotónico: `open` → `answered` | `agent` | `expired`, nunca vuelve. */
    status: text("status", { enum: ["open", "answered", "agent", "expired"] })
      .notNull()
      .default("open"),
    closedAt: timestamp("closed_at"),
    responderUserId: text("responder_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    /** Copia del nombre: la fila se sigue leyendo si la cuenta se elimina. */
    responderName: text("responder_name"),
    responderVia: text("responder_via", { enum: ["crm", "phone"] }),
    responseMs: integer("response_ms"),
    /** Reserva del aviso: no NULL = ya se avisó (o se intentó). */
    alertedAt: timestamp("alerted_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("attention_wait_open_uq")
      .on(t.conversationId)
      .where(sql`${t.status} = 'open'`),
    index("attention_wait_org_started_idx").on(t.organizationId, t.startedAt),
    index("attention_wait_open_idx")
      .on(t.status, t.startedAt)
      .where(sql`${t.status} = 'open'`),
  ]
);

/** 048: aviso al propietario cuando un cliente espera (apagado por defecto). */
export const attentionSettings = pgTable(
  "attention_settings",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    alertEnabled: boolean("alert_enabled").notNull().default(false),
    /** También define «tarde» en Métricas (5–120). */
    alertMinutes: integer("alert_minutes").notNull().default(15),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("attention_settings_org_uq").on(t.organizationId)]
);

export const metaCredentials = pgTable(
  "meta_credentials",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    wabaId: text("waba_id").notNull(),
    phoneNumberId: text("phone_number_id").notNull(),
    displayPhoneNumber: text("display_phone_number"),
    verifiedName: text("verified_name"),
    tokenCipher: text("token_cipher").notNull(),
    tokenIv: text("token_iv").notNull(),
    tokenTag: text("token_tag").notNull(),
    status: text("status", { enum: ["connected", "reconnect_required"] })
      .notNull()
      .default("connected"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("meta_credentials_org_uq").on(t.organizationId),
    // El webhook enruta por phone_number_id: debe ser único en la instancia.
    uniqueIndex("meta_credentials_phone_uq").on(t.phoneNumberId),
  ]
);

/**
 * Config de IA por empresa (US3, data-model 003): token del proveedor LLM
 * cifrado en reposo (AES-256-GCM) + modelos opcionales (NULL = default de
 * producto). A lo sumo UNA config por organización.
 */
export const aiCredentials = pgTable(
  "ai_credentials",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    tokenCipher: text("token_cipher").notNull(),
    tokenIv: text("token_iv").notNull(),
    tokenTag: text("token_tag").notNull(),
    /** Modelo del agente; NULL = default de producto. */
    model: text("model"),
    /** Modelo del juez del Laboratorio; NULL = default (o el del agente). */
    judgeModel: text("judge_model"),
    /** 015: modelo con entrada de audio para transcribir notas de voz del
     * entrenador; NULL = default de producto (nunca el del agente: puede no
     * aceptar audio). */
    transcriptionModel: text("transcription_model"),
    /** 022: modelo con entrada de imagen (visión) para las imágenes del
     * Entrenador y las de los clientes (020); NULL = default de producto. */
    visionModel: text("vision_model"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ai_credentials_org_uq").on(t.organizationId)]
);

export const agentProfile = pgTable(
  "agent_profile",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    /**
     * En qué conversaciones responde el agente. `all` = en todas (las
     * nuevas nacen con la IA prendida, lo de siempre). `selected` = modo de
     * prueba: las nuevas nacen con la IA APAGADA y el equipo la prende chat
     * por chat (`conversation.ai_enabled`). Lo lee `getOrCreateConversation`
     * al crear; reglas puras en `src/lib/agent-scope.ts`.
     */
    agentScope: text("agent_scope", { enum: ["all", "selected"] }).notNull().default("all"),
    name: text("name").notNull().default("Asistente"),
    tone: text("tone"),
    instructions: text("instructions"),
    escalationRules: text("escalation_rules"),
    greeting: text("greeting"),
    /** 022: espera (ms) desde el último mensaje del cliente antes de que el
     * agente responda; NULL = default de instancia (`AGENT_COALESCE_MS`). */
    replyDelayMs: integer("reply_delay_ms"),
    /**
     * 025: «Este WhatsApp también es mi número personal». El agente no le
     * responde a contactos conocidos del celular (`contact.known_from_phone_at`)
     * y, ante un mensaje personal de un número nuevo, calla sin escalar.
     */
    sharedPersonalNumber: boolean("shared_personal_number").notNull().default(false),
    /**
     * 031: cuánto se calla el agente (ms) después de que alguien del equipo
     * escribe en un chat; también lo que tarda en vencer una pausa o una
     * atención humana. NULL = 10 minutos.
     */
    teamSilenceMs: integer("team_silence_ms"),
    /**
     * 039: el agente MIRA los videos del cliente (los describe el modelo de
     * visión, como las imágenes). Apagado por defecto: un video gasta muchos
     * más tokens que una foto, así que lo decide cada empresa.
     */
    readVideos: boolean("read_videos").notNull().default(false),
    /**
     * 049: la conversación se etiqueta sola cuando el cliente manda un
     * comprobante de pago. Apagado por defecto: lo decide cada empresa.
     */
    tagPaymentReceipts: boolean("tag_payment_receipts").notNull().default(false),
    /**
     * 050: el tope de las instrucciones sube de 15.000 a 30.000 caracteres
     * (`instructionsLimit` en `src/lib/agent-profile-limits.ts`). Apagado por
     * defecto: un texto más largo gasta más tokens en CADA respuesta, así
     * que lo decide cada empresa.
     */
    extendedInstructions: boolean("extended_instructions").notNull().default(false),
    /**
     * 055: los contactos se agendan solos (nombre del perfil de WhatsApp al
     * crearlos y el que la persona le dice al agente). Apagado, el contacto
     * nuevo queda con su número y lo agenda el equipo a mano. Encendido por
     * defecto: es lo que el CRM hizo siempre.
     */
    autoSaveContactNames: boolean("auto_save_contact_names").notNull().default(true),
    /**
     * 042: seguimiento automático — hasta dos recordatorios dentro de la
     * ventana de 24 h cuando el cliente deja de contestar. Apagado por
     * defecto: ninguna empresa cambia hasta que la encienden.
     */
    followUpEnabled: boolean("follow_up_enabled").notNull().default(false),
    /** 042: horario permitido (hora local, fin excluido) y su zona. */
    followUpTimezone: text("follow_up_timezone").notNull().default("America/Argentina/Cordoba"),
    followUpStartHour: integer("follow_up_start_hour").notNull().default(9),
    followUpEndHour: integer("follow_up_end_hour").notNull().default(21),
    /** 042: textos de respaldo (si el modelo falla); NULL = los del CRM. */
    followUpText1: text("follow_up_text_1"),
    followUpText2: text("follow_up_text_2"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("agent_profile_org_uq").on(t.organizationId)]
);

/**
 * 042: registro de los seguimientos automáticos, enviados u omitidos. La
 * fila se RESERVA antes de enviar: el UNIQUE por conversación + ciclo + paso
 * hace que un reinicio o dos réplicas nunca manden el mismo dos veces.
 * El ciclo lo abre el último mensaje del cliente (`cycle_message_id`).
 */
export const agentFollowUp = pgTable(
  "agent_follow_up",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    cycleMessageId: text("cycle_message_id").notNull(),
    step: integer("step").notNull(),
    status: text("status", { enum: ["reserved", "sent", "skipped", "failed"] }).notNull(),
    reason: text("reason"),
    text: text("text"),
    source: text("source", { enum: ["agent", "fallback"] }),
    messageId: text("message_id"),
    /** Etapa del lead al decidir (open/won/lost), para el registro. */
    stageKind: text("stage_kind"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    sentAt: timestamp("sent_at"),
    repliedAt: timestamp("replied_at"),
  },
  (t) => [
    uniqueIndex("agent_follow_up_cycle_uq").on(t.conversationId, t.cycleMessageId, t.step),
    index("agent_follow_up_org_created_idx").on(t.organizationId, t.createdAt),
  ]
);

export const kbEntry = pgTable(
  "kb_entry",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["qa", "block"] }).notNull(),
    question: text("question"),
    answer: text("answer"),
    content: text("content"),
    /** 015: origen de la entrada (chip en Agente): manual, sugerencia del
     * Laboratorio o enseñanza por chat del entrenador. */
    source: text("source", { enum: ["manual", "lab", "trainer", "assistant"] })
      .notNull()
      .default("manual"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("kb_org_idx").on(t.organizationId)]
);

/**
 * Auditoría de cambios del agente (015): cada alta/edición/baja del
 * conocimiento o del perfil aplicada por el entrenador, con el estado
 * anterior y posterior para poder deshacerla. `message_id` apunta a la
 * respuesta del agente que la reportó (sin cascade: borrar el hilo no borra
 * la auditoría).
 */
export const agentChange = pgTable(
  "agent_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    messageId: text("message_id").references(() => message.id, {
      onDelete: "set null",
    }),
    source: text("source", { enum: ["trainer", "manual", "lab", "assistant"] })
      .notNull()
      .default("trainer"),
    op: text("op", {
      enum: ["kb_add", "kb_update", "kb_delete", "profile_update"],
    }).notNull(),
    /** id de kb_entry, o nombre del campo del perfil. */
    targetId: text("target_id"),
    before: jsonb("before"),
    after: jsonb("after"),
    summary: text("summary").notNull(),
    revertedAt: timestamp("reverted_at"),
    revertedBy: text("reverted_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("agent_change_org_created_idx").on(t.organizationId, t.createdAt)]
);

/**
 * Media adjunta a un mensaje (015, notas de voz del entrenador). 1:1 con el
 * mensaje; se sirve SOLO autenticada y por tenant en /api/message-media/{id}
 * (a diferencia de template_media, que Meta descarga sin auth).
 */
export const messageMedia = pgTable("message_media", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  messageId: text("message_id")
    .notNull()
    .unique()
    .references(() => message.id, { onDelete: "cascade" }),
  /** Normalizado, sin `;codecs=` (audio/mp4, audio/ogg, audio/wav…). */
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  durationMs: integer("duration_ms"),
  /** 026: nombre original del documento (enviado o recibido), saneado. */
  fileName: text("file_name"),
  data: bytea("data").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const template = pgTable(
  "template",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    language: text("language").notNull(),
    category: text("category").notNull(),
    /**
     * Categoría ANTERIOR cuando Meta recategorizó la plantilla (p. ej.
     * UTILITY → MARKETING). NULL = Meta no la cambió. La llenan el sync y el
     * webhook `template_category_update` (`categoryPatch` en
     * `src/lib/template-category.ts`).
     */
    previousCategory: text("previous_category"),
    body: text("body").notNull(),
    status: text("status", {
      enum: ["draft", "pending", "approved", "rejected"],
    })
      .notNull()
      .default("draft"),
    rejectionReason: text("rejection_reason"),
    waTemplateId: text("wa_template_id"),
    /** 009: origen de cada variable ({{i+1}} ↔ posición i). NULL = plantilla
     * anterior a la feature: conserva el flujo legado completo. */
    variableBindings: jsonb("variable_bindings").$type<string[] | null>(),
    /** Fix dic-2026: ejemplo de cada variable TAL COMO se mandó a Meta
     * (posición i ↔ {{i+1}}). Meta decide la categoría leyendo el cuerpo
     * con estos valores. NULL = creada antes: se piden al editarla. */
    variableExamples: jsonb("variable_examples").$type<string[] | null>(),
    /** 052: marcas ISO de las ediciones hechas a la plantilla APROBADA (Meta:
     * 1 cada 24 h, 10 cada 30 días). Solo se guardan las de los últimos 30. */
    approvedEdits: jsonb("approved_edits")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("template_org_name_lang_uq").on(
      t.organizationId,
      t.name,
      t.language
    ),
  ]
);

/**
 * Imagen de encabezado de una plantilla (008). 1:1 real (template_id UNIQUE):
 * borrar la plantilla arrastra su binario por cascade. El id (tm_…) es el
 * segmento público no adivinable de /api/template-media/{id} — la ruta sirve
 * el binario sin auth porque Meta lo descarga en cada envío.
 */
export const templateMedia = pgTable("template_media", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  templateId: text("template_id")
    .notNull()
    .unique()
    .references(() => template.id, { onDelete: "cascade" }),
  mime: text("mime").notNull(),
  byteSize: integer("byte_size").notNull(),
  bytes: bytea("bytes").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const agentTestRun = pgTable(
  "agent_test_run",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["running", "done", "failed"] })
      .notNull()
      .default("running"),
    score: integer("score"),
    error: text("error"),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [
    // Lock de concurrencia en BD: máximo 1 corrida activa por organización.
    uniqueIndex("test_run_org_running_uq")
      .on(t.organizationId)
      .where(sql`${t.status} = 'running'`),
    index("test_run_org_idx").on(t.organizationId, t.startedAt),
  ]
);

export const agentTestCase = pgTable(
  "agent_test_case",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => agentTestRun.id, { onDelete: "cascade" }),
    persona: text("persona").notNull(),
    conversationId: text("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    transcript: jsonb("transcript"),
    veredicto: text("veredicto", { enum: ["verde", "amarillo", "rojo"] }),
    hallazgos: jsonb("hallazgos"),
    status: text("status", {
      enum: ["pending", "running", "done", "judge_failed"],
    })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("test_case_run_idx").on(t.runId)]
);

/* ============================================================
 * Campañas (feature 004): envío de plantillas con consentimiento,
 * cupo por ventana móvil de 24h y estado por destinatario.
 * ============================================================ */

export const campaign = pgTable(
  "campaign",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** NULL cuando la plantilla se borró (solo posible con la campaña ya
     * terminada); `templateName` conserva el nombre para el historial. */
    templateId: text("template_id").references(() => template.id, {
      onDelete: "set null",
    }),
    templateName: text("template_name"),
    /** Vacío = todos los elegibles; si no, contactos con AL MENOS una. */
    tagFilter: text("tag_filter").array().notNull().default(sql`'{}'::text[]`),
    /** 043: solo contactos que llegaron hace al menos N días (origen o alta).
     * NULL = sin filtro. */
    arrivedMinDays: integer("arrived_min_days"),
    variableMode: text("variable_mode", {
      enum: ["contact_name", "fixed"],
    })
      .notNull()
      .default("contact_name"),
    variableText: text("variable_text"),
    /** 009: textos libres congelados al crear la campaña (uno por binding
     * free_text de la plantilla, en orden). NULL en campañas legadas. */
    variableValues: jsonb("variable_values").$type<string[] | null>(),
    /** Transiciones finales con guard WHERE (monotónicas, patrón lab). */
    status: text("status", {
      enum: ["draft", "running", "paused", "completed", "cancelled"],
    })
      .notNull()
      .default("draft"),
    pausedReason: text("paused_reason", {
      enum: ["manual", "daily_limit", "channel", "error"],
    }),
    /** Anti doble-runner (004): pause/resume la incrementa; un runner cuya
     * generación ya no coincide se auto-termina (deploys con solape incl.). */
    runnerGeneration: integer("runner_generation").notNull().default(0),
    launchedAt: timestamp("launched_at"),
    completedAt: timestamp("completed_at"),
    cancelledAt: timestamp("cancelled_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("campaign_org_created_idx").on(t.organizationId, t.createdAt)]
);

export const campaignRecipient = pgTable(
  "campaign_recipient",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaign.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    /**
     * Fuente de verdad anti-duplicados: `sending` CON wa_message_id = ya
     * enviado (el revive lo promueve a sent); SIN wamid = re-intentable.
     * Entregado/leído NO viven acá: derivan de message.status por JOIN.
     */
    status: text("status", {
      enum: ["pending", "sending", "sent", "failed", "skipped"],
    })
      .notNull()
      .default("pending"),
    skipReason: text("skip_reason", {
      enum: ["opted_out", "ineligible", "cancelled"],
    }),
    error: text("error"),
    // Borrar la conversación desde la Bandeja suelta el vínculo y conserva
    // el destinatario (y los números de la campaña); sin esto el borrado
    // fallaba por la FK.
    conversationId: text("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    messageId: text("message_id").references(() => message.id, {
      onDelete: "set null",
    }),
    waMessageId: text("wa_message_id"),
    sentAt: timestamp("sent_at"),
    repliedAt: timestamp("replied_at"),
  },
  (t) => [
    uniqueIndex("campaign_recipient_uq").on(t.campaignId, t.contactId),
    index("campaign_recipient_org_campaign_status_idx").on(
      t.organizationId,
      t.campaignId,
      t.status
    ),
    // Side-effects de la ingesta (respondió / opt-out) buscan por contacto.
    index("campaign_recipient_org_contact_idx").on(
      t.organizationId,
      t.contactId
    ),
  ]
);

/**
 * Registro de iniciaciones (cupo FR-015): una fila por plantilla enviada con
 * ventana de servicio cerrada. Cupo usado = contactos ÚNICOS en las últimas
 * 24h móviles (semántica oficial de Meta, research D4).
 */
export const initiatedSend = pgTable(
  "initiated_send",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at").notNull().defaultNow(),
  },
  (t) => [index("initiated_send_org_sent_idx").on(t.organizationId, t.sentAt)]
);

/**
 * Importación del historial del celular (017, coexistence): UNA fila por
 * empresa con el estado de la sincronización pedida a Meta y sus contadores.
 */
export const historyImport = pgTable("history_import", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  status: text("status", {
    enum: ["idle", "requested", "receiving", "done", "failed", "declined"],
  })
    .notNull()
    .default("idle"),
  /** Ventana que se conserva al ingerir (Meta manda hasta 180). */
  days: integer("days").notNull().default(60),
  requestId: text("request_id"),
  requestedAt: timestamp("requested_at"),
  lastChunkAt: timestamp("last_chunk_at"),
  finishedAt: timestamp("finished_at"),
  progress: integer("progress").notNull().default(0),
  importedMessages: integer("imported_messages").notNull().default(0),
  skippedOld: integer("skipped_old").notNull().default(0),
  threads: integer("threads").notNull().default(0),
  lastErrorCode: text("last_error_code"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * 044: ajustes del pipeline por empresa. `stale_lost_days` = pasar a perdido
 * los leads de etapas abiertas tras N días sin que el cliente escriba;
 * NULL = apagado (el default: cada negocio tiene sus tiempos).
 */
export const pipelineSettings = pgTable(
  "pipeline_settings",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    staleLostDays: integer("stale_lost_days"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pipeline_settings_org_uq").on(t.organizationId)]
);

export const sendSettings = pgTable(
  "send_settings",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Freno del CRM, no el límite real de Meta (tier). Default: 250. */
    dailyInitiatedLimit: integer("daily_initiated_limit").notNull().default(250),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("send_settings_org_uq").on(t.organizationId)]
);

/* ============================================================
 * Integraciones (feature 005): Google Calendar por empresa + turnos.
 * ============================================================ */

/**
 * Conexión de calendario POR EMPRESA (data-model 005): refresh token
 * cifrado (AES-256-GCM), caché cifrada del access token, calendario destino
 * y reglas de turnos. A lo sumo UNA por organización.
 */
export const calendarIntegration = pgTable(
  "calendar_integration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: ["google"] }).notNull().default("google"),
    accountEmail: text("account_email"),
    calendarId: text("calendar_id").notNull().default("primary"),
    calendarName: text("calendar_name"),
    timezone: text("timezone")
      .notNull()
      .default("America/Argentina/Buenos_Aires"),
    refreshTokenCipher: text("refresh_token_cipher").notNull(),
    refreshTokenIv: text("refresh_token_iv").notNull(),
    refreshTokenTag: text("refresh_token_tag").notNull(),
    accessTokenCipher: text("access_token_cipher"),
    accessTokenIv: text("access_token_iv"),
    accessTokenTag: text("access_token_tag"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    /** reconnect_required: refresh rechazado (invalid_grant) — research D9. */
    status: text("status", { enum: ["connected", "reconnect_required"] })
      .notNull()
      .default("connected"),
    agentBookingEnabled: boolean("agent_booking_enabled").notNull().default(true),
    slotMinutes: integer("slot_minutes").notNull().default(30),
    bufferMinutes: integer("buffer_minutes").notNull().default(0),
    minLeadHours: integer("min_lead_hours").notNull().default(2),
    horizonDays: integer("horizon_days").notNull().default(14),
    /** { "0".."6": [["HH:MM","HH:MM"], …] } — 0 = domingo. */
    weeklyHours: jsonb("weekly_hours").notNull(),
    bookingInstructions: text("booking_instructions"),
    connectedBy: text("connected_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("calendar_integration_org_uq").on(t.organizationId)]
);

/**
 * Conexión de Instagram Direct por empresa (023): la cuenta profesional que
 * el dueño conectó con Business Login for Instagram. Token de usuario de
 * Instagram (60 días, renovable) cifrado AES-256-GCM. A lo sumo UNA por
 * empresa, y una cuenta de Instagram en UNA sola empresa de la instancia:
 * el webhook enruta por `ig_user_id`.
 */
export const instagramIntegration = pgTable(
  "instagram_integration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** ID de la cuenta profesional: el `entry.id` de los webhooks. */
    igUserId: text("ig_user_id").notNull(),
    username: text("username"),
    name: text("name"),
    profilePictureUrl: text("profile_picture_url"),
    tokenCipher: text("token_cipher").notNull(),
    tokenIv: text("token_iv").notNull(),
    tokenTag: text("token_tag").notNull(),
    tokenExpiresAt: timestamp("token_expires_at").notNull(),
    /** Última emisión o renovación: Meta solo renueva tokens con ≥24 h. */
    tokenRefreshedAt: timestamp("token_refreshed_at").notNull().defaultNow(),
    /** reconnect_required: Meta rechazó el token (vencido o revocado). */
    status: text("status", { enum: ["connected", "reconnect_required"] })
      .notNull()
      .default("connected"),
    connectedBy: text("connected_by"),
    /**
     * 023: importación del historial (Conversations API). `idle` = nunca se
     * importó (el ticker la dispara sola una vez); `running` lleva
     * `history_started_at` para no correr dos a la vez.
     */
    historyStatus: text("history_status", { enum: ["idle", "running", "done", "failed"] })
      .notNull()
      .default("idle"),
    historyStartedAt: timestamp("history_started_at"),
    historyFinishedAt: timestamp("history_finished_at"),
    historyThreads: integer("history_threads").notNull().default(0),
    historyMessages: integer("history_messages").notNull().default(0),
    historyError: text("history_error"),
    /**
     * 030: permisos que Meta CONCEDIÓ en el Business Login. NULL = conexión
     * anterior a 030 (solo perfil + mensajes): para comentarios hay que
     * reconectar.
     */
    grantedScopes: text("granted_scopes").array(),
    /** 030: campos del webhook que Instagram aceptó para la cuenta. */
    subscribedFields: text("subscribed_fields").array(),
    /** 030 (US2): palabras que ocultan un comentario. */
    moderationWords: text("moderation_words").array().notNull().default(sql`'{}'::text[]`),
    /** 030 (US4): preguntas frecuentes (ice breakers) y menú fijo. */
    iceBreakers: text("ice_breakers").array().notNull().default(sql`'{}'::text[]`),
    persistentMenu: jsonb("persistent_menu").$type<IgMenuItem[]>().notNull().default(sql`'[]'::jsonb`),
    profileSyncedAt: timestamp("profile_synced_at"),
    profileError: text("profile_error"),
    /** 030 (US8): última vez que llegó un `standby` (otra app maneja los hilos). */
    standbySeenAt: timestamp("standby_seen_at"),
    /** 030: último comentario que llegó POR WEBHOOK (acceso avanzado). */
    commentsWebhookAt: timestamp("comments_webhook_at"),
    /** 030: última consulta de comentarios (respaldo del webhook). */
    commentsPolledAt: timestamp("comments_polled_at"),
    /** 030: último error de la consulta de comentarios (en castellano). */
    commentsError: text("comments_error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("instagram_integration_org_uq").on(t.organizationId),
    uniqueIndex("instagram_integration_account_uq").on(t.igUserId),
  ]
);

/**
 * 030 (US1): regla de respuesta a comentarios («comentá ALGO y te mando el
 * link»). La define el dueño; el motor la aplica a cada comentario nuevo.
 */
export const instagramCommentRule = pgTable(
  "instagram_comment_rule",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** media = las publicaciones elegidas · all = todas · live = los vivos. */
    target: text("target", { enum: ["media", "all", "live"] }).notNull(),
    mediaIds: text("media_ids").array().notNull().default(sql`'{}'::text[]`),
    /** Copia de las publicaciones elegidas para mostrarlas sin pedirlas. */
    mediaPreview: jsonb("media_preview").$type<IgMediaPreview[]>().notNull().default(sql`'[]'::jsonb`),
    /** Vacío = cualquier comentario. Se comparan sin mayúsculas ni tildes. */
    keywords: text("keywords").array().notNull().default(sql`'{}'::text[]`),
    dmText: text("dm_text").notNull(),
    /** Respuesta rápida del DM («Quiero el link»). */
    buttonLabel: text("button_label"),
    /** Sale cuando la persona responde el DM (el link). */
    followUpText: text("follow_up_text"),
    /** Respuestas públicas al comentario (se elige una al azar). */
    publicReplies: text("public_replies").array().notNull().default(sql`'{}'::text[]`),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("instagram_comment_rule_org_idx").on(t.organizationId, t.createdAt)]
);

/**
 * 030: cada comentario que vio el CRM, con lo que se hizo. UNIQUE por
 * (org, comment_id) = idempotencia: el webhook y la consulta pueden traer el
 * mismo comentario y el DM sale una sola vez (Constitución IV).
 */
export const instagramCommentEvent = pgTable(
  "instagram_comment_event",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    commentId: text("comment_id").notNull(),
    mediaId: text("media_id"),
    /** ID de quien comentó (`from.id`). */
    fromId: text("from_id").notNull(),
    username: text("username"),
    text: text("text"),
    live: boolean("live").notNull().default(false),
    source: text("source", { enum: ["webhook", "poll"] }).notNull(),
    ruleId: text("rule_id"),
    /**
     * processing = reservado (el DM está saliendo) · replied = DM enviado ·
     * hidden = ocultado por moderación · ignored = no aplica ninguna regla ·
     * skipped = aplicaba pero no corresponde (repetido, tope) · failed.
     */
    status: text("status", {
      enum: ["processing", "replied", "hidden", "ignored", "skipped", "failed"],
    }).notNull(),
    detail: text("detail"),
    hidden: boolean("hidden").notNull().default(false),
    publicReplyId: text("public_reply_id"),
    /** IGSID que devolvió la respuesta privada (el de los DMs). */
    recipientId: text("recipient_id"),
    conversationId: text("conversation_id"),
    /** El seguimiento ya salió (o no corresponde): no se vuelve a mandar. */
    followUpDoneAt: timestamp("follow_up_done_at"),
    commentedAt: timestamp("commented_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("instagram_comment_event_org_comment_uq").on(t.organizationId, t.commentId),
    index("instagram_comment_event_org_created_idx").on(t.organizationId, t.createdAt),
    index("instagram_comment_event_org_from_idx").on(t.organizationId, t.fromId),
  ]
);

/** 030 (US5): link `ig.me/<cuenta>?ref=<slug>` con nombre e instrucción. */
export const instagramEntryLink = pgTable(
  "instagram_entry_link",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    label: text("label").notNull(),
    instruction: text("instruction"),
    /** Conversaciones que llegaron por este link. */
    uses: integer("uses").notNull().default(0),
    lastUsedAt: timestamp("last_used_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("instagram_entry_link_org_slug_uq").on(t.organizationId, t.slug)]
);

/**
 * Turno registrado en el CRM (data-model 005). UNIQUE (org, contacto,
 * inicio) = idempotencia de la acción del agente (FR-012).
 */
export const appointment = pgTable(
  "appointment",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contact.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    googleEventId: text("google_event_id"),
    calendarId: text("calendar_id").notNull(),
    startsAt: timestamp("starts_at").notNull(),
    endsAt: timestamp("ends_at").notNull(),
    timezone: text("timezone").notNull(),
    title: text("title").notNull(),
    note: text("note"),
    status: text("status", { enum: ["confirmed", "cancelled"] })
      .notNull()
      .default("confirmed"),
    createdBy: text("created_by", { enum: ["agent", "user"] })
      .notNull()
      .default("agent"),
    cancelledAt: timestamp("cancelled_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("appointment_org_contact_start_uq").on(
      t.organizationId,
      t.contactId,
      t.startsAt
    ),
    index("appointment_org_starts_idx").on(t.organizationId, t.startsAt),
  ]
);

/* ============================================================
 * Web Push (013): claves VAPID por empresa + suscripciones por dispositivo
 * ============================================================ */

/** Claves VAPID de la empresa (generadas al primer uso). La privada va
 * cifrada con lib/crypto (AES-256-GCM) y jamás sale al cliente. */
export const pushVapidKey = pgTable("push_vapid_key", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  publicKey: text("public_key").notNull(),
  privateKey: jsonb("private_key")
    .$type<{ cipher: string; iv: string; tag: string }>()
    .notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** Un dispositivo (navegador) suscripto, ligado a la empresa activa al
 * activarlo y al usuario. `endpoint` es único: re-activar re-liga. */
export const pushSubscription = pgTable(
  "push_subscription",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** `all`: todo entrante · `handoff`: solo atención humana (FR-005). */
    mode: text("mode", { enum: ["all", "handoff"] })
      .notNull()
      .default("all"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at"),
  },
  (t) => [
    uniqueIndex("push_subscription_endpoint_uq").on(t.endpoint),
    index("push_subscription_org_user_idx").on(t.organizationId, t.userId),
  ]
);

/* ============================================================
 * API pública (014): claves por empresa + idempotencia de envíos
 * ============================================================ */

/**
 * Clave de API POR EMPRESA (014, data-model). En reposo solo el hash
 * SHA-256 de la clave completa (256 bits de entropía: se busca por hash,
 * índice único) y un prefijo visible para identificarla. Revocar es soft
 * delete: la fila queda para que el hilo siga mostrando quién envió.
 */
export const apiKey = pgTable(
  "api_key",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at"),
    revokedAt: timestamp("revoked_at"),
  },
  (t) => [
    uniqueIndex("api_key_hash_uq").on(t.keyHash),
    index("api_key_org_idx").on(t.organizationId, t.createdAt),
  ]
);

/**
 * Idempotencia de `POST /api/v1/messages` (014, D2): reserva-primero.
 * `status_code = 0` = en curso; con respuesta = replay. Solo se conserva si
 * el mensaje se creó; ante error se borra para que el cliente reintente.
 */
export const apiRequest = pgTable(
  "api_request",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    apiKeyId: text("api_key_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull().default(0),
    responseBody: jsonb("response_body").$type<Record<string, unknown> | null>(),
    messageId: text("message_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("api_request_org_key_uq").on(t.organizationId, t.idempotencyKey),
  ]
);

/* ============================================================
 * Conector MCP por empresa (016): servidor Model Context Protocol
 * remoto de SOLO LECTURA (JSON-RPC 2.0 sobre HTTP). Transporte
 * genérico + perfil por proveedor (Constitución II, categoría 5).
 * ============================================================ */

/**
 * Conexión MCP POR EMPRESA (data-model 016) — patrón calcado de
 * calendar_integration: credencial cifrada en reposo (AES-256-GCM), a la UI
 * solo viaja lo visible (host, perfil, estado, catálogo), todo acceso
 * scoped. A lo sumo UNA por organización. La habilita el SUPER ADMIN: la
 * fila EXISTE aunque no haya credencial (`status='enabled'`), y esa
 * existencia ES la habilitación que hace aparecer la tarjeta (FR-001).
 */
export const mcpIntegration = pgTable(
  "mcp_integration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * Perfil que sabe leer las herramientas del proveedor y renderizar
     * precios y enlaces. `generic` = sin herramientas para el agente: un
     * servidor sin perfil conocido se conecta y se diagnostica, pero NO se
     * le ofrece al modelo (FR-007).
     */
    profile: text("profile", { enum: ["generic", "altos_de_calamuchita", "minihotel"] })
      .notNull()
      .default("generic"),
    /** Nombre visible en la tarjeta y en el prompt del agente. */
    label: text("label").notNull(),
    /**
     * Endpoint JSON-RPC. Lo escribe SOLO el super admin (FR-001/FR-002);
     * validado anti-SSRF al guardar y RE-validado sobre la IP resuelta en
     * cada conexión (FR-003).
     */
    endpointUrl: text("endpoint_url").notNull(),
    authScheme: text("auth_scheme", { enum: ["bearer", "api_key_header"] })
      .notNull()
      .default("bearer"),
    /**
     * Credencial cifrada (AES-256-GCM, lib/crypto). Columna jsonb única y no
     * la terna cipher/iv/tag porque acá el secreto es nullable EN BLOQUE:
     * con tres columnas hay que mantener tres NULL sincronizados. Precedente:
     * push_vapid_key.privateKey (013). NULL = habilitada sin conectar
     * (initialize y tools/list andan igual; tools/call no) — FR-004.
     */
    credential: jsonb("credential").$type<{
      cipher: string;
      iv: string;
      tag: string;
    } | null>(),
    /** Últimos 4, único fragmento que ve la UI (Constitución I). */
    credentialLast4: text("credential_last4"),
    /**
     * enabled = habilitada sin credencial válida · connected = handshake OK ·
     * reconnect_required = el servidor devolvió unauthorized ·
     * disabled = apagada sin perder catálogo ni historial.
     */
    status: text("status", {
      enum: ["enabled", "connected", "reconnect_required", "disabled"],
    })
      .notNull()
      .default("enabled"),
    /**
     * stateless = tools/call directo · initialize = handshake previo y
     * Mcp-Session-Id en cada llamada. Lo decide el handshake, no una
     * suposición: el MCP de Altos resultó stateless (research D1).
     */
    sessionMode: text("session_mode", { enum: ["stateless", "initialize"] })
      .notNull()
      .default("stateless"),
    serverName: text("server_name"),
    serverVersion: text("server_version"),
    protocolVersion: text("protocol_version"),
    /**
     * `instructions` del initialize. DATO del proveedor: va al prompt
     * delimitado, saneado y truncado, jamás como regla (FR-011).
     */
    instructions: text("instructions"),
    /** Opt-IN explícito a las instrucciones del servidor (corrección de seguridad). */
    useServerInstructions: boolean("use_server_instructions")
      .notNull()
      .default(false),
    /**
     * tools/list congelado en el último handshake. 032: además del nombre y
     * la descripción, el título, el esquema de parámetros, las anotaciones y
     * la FIRMA (hash de lo anterior): con eso el agente usa cualquier
     * herramienta habilitada sin un deploy. Filas viejas: solo los tres
     * primeros campos (siguen andando hasta el próximo «Verificar»).
     */
    tools: jsonb("tools").$type<
      | {
          name: string;
          description: string | null;
          readOnly: boolean;
          title?: string | null;
          inputSchema?: Record<string, unknown> | null;
          annotations?: Record<string, boolean> | null;
          signature?: string;
        }[]
      | null
    >(),
    /**
     * 032: qué herramientas del servidor puede usar el agente, decidido por
     * una PERSONA (propietario o super admin). Sin entrada para una
     * herramienta rige el default: consulta activa, escritura pendiente. La
     * aprobación de una escritura vale para su `signature`: si el servidor
     * cambia la definición, vuelve a pendiente.
     */
    toolPolicy: jsonb("tool_policy").$type<Record<
      string,
      { enabled: boolean; signature: string | null; by: string | null; at: string }
    > | null>(),
    lastHandshakeAt: timestamp("last_handshake_at"),
    lastErrorCode: text("last_error_code"),
    lastErrorAt: timestamp("last_error_at"),
    /** Prefetch del catálogo (list-search-options) que va al system prompt. */
    /**
     * 028: configuración NO secreta del proveedor cuando no es un servidor MCP
     * (MiniHotel: código de hotel, tarifa, enlace del motor de reservas,
     * mostrar precios). La valida y la interpreta el perfil; `null` para los
     * perfiles MCP. La credencial NUNCA va acá: sigue en `credential`.
     */
    providerConfig: jsonb("provider_config").$type<Record<string, unknown> | null>(),
    catalog: jsonb("catalog").$type<Record<string, unknown> | null>(),
    catalogFetchedAt: timestamp("catalog_fetched_at"),
    catalogTtlMinutes: integer("catalog_ttl_minutes").notNull().default(60),
    /**
     * Zona horaria del negocio del proveedor: sin esto, en UTC y después de
     * las 21 h de Córdoba, "mañana" resuelve un día de más — justo el prime
     * time de WhatsApp para cabañas.
     */
    timezone: text("timezone").notNull().default("America/Argentina/Cordoba"),
    /** El agente puede llamar herramientas (independiente de estar conectada). */
    agentToolsEnabled: boolean("agent_tools_enabled").notNull().default(true),
    /**
     * Deadline y tope de respuesta POR EMPRESA: el servidor lo opera el
     * cliente y su latencia no es nuestra.
     */
    timeoutMs: integer("timeout_ms").notNull().default(10000),
    maxResponseBytes: integer("max_response_bytes").notNull().default(524288),
    enabledBy: text("enabled_by"),
    enabledAt: timestamp("enabled_at").notNull().defaultNow(),
    connectedBy: text("connected_by"),
    connectedAt: timestamp("connected_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("mcp_integration_org_uq").on(t.organizationId)]
);

/**
 * Bitácora de llamadas al MCP (016): diagnóstico y EVIDENCIA del sandbox.
 * No es idempotencia tipo webhook (Principio IV rige lo ENTRANTE): lo
 * saliente se reintenta y su resultado cambia con el tiempo, por eso NO hay
 * unique sobre args_hash. `is_test` marca las simuladas del Laboratorio:
 * esas JAMÁS salieron a la red, y con una query se demuestra (SC-003).
 */
export const mcpToolCall = pgTable(
  "mcp_tool_call",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    integrationId: text("integration_id")
      .notNull()
      .references(() => mcpIntegration.id, { onDelete: "cascade" }),
    /** set null al borrar el hilo: la métrica sobrevive (patrón agent_change). */
    conversationId: text("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    tool: text("tool").notNull(),
    /** SHA-256 de los argumentos normalizados (node:crypto). */
    argsHash: text("args_hash").notNull(),
    /** Argumentos enviados. JAMÁS la credencial. */
    args: jsonb("args").$type<Record<string, unknown>>(),
    status: text("status", { enum: ["ok", "error"] }).notNull(),
    /**
     * Código estable del proveedor (unknown_city…) o nuestro de transporte
     * (timeout, too_large, blocked_host, bad_payload, unauthorized).
     */
    errorCode: text("error_code"),
    /** Texto propio ya redactado y truncado: nunca el del tercero (FR-016). */
    errorMessage: text("error_message"),
    httpStatus: integer("http_status"),
    durationMs: integer("duration_ms"),
    responseBytes: integer("response_bytes"),
    /**
     * 032: la herramienta ESCRIBE en el sistema del tercero (p. ej. registra
     * una reserva). Con `status='ok'` + `argsHash` es lo que impide repetirla
     * en la misma conversación.
     */
    write: boolean("write").notNull().default(false),
    /**
     * 032: extracto SANEADO (≤ 1.500 caracteres) del resultado de una
     * herramienta genérica. Es la memoria de la conversación: el `draft_id`
     * de una reserva en preparación sobrevive entre turnos. Nunca la
     * credencial; nunca bytes crudos sin sanear.
     */
    resultExcerpt: text("result_excerpt"),
    isTest: boolean("is_test").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("mcp_tool_call_org_created_idx").on(t.organizationId, t.createdAt),
    index("mcp_tool_call_org_conv_idx").on(
      t.organizationId,
      t.conversationId,
      t.createdAt
    ),
  ]
);

/* ============================================================
 * 025 — Publicaciones de Mercado Libre por empresa
 * ============================================================ */

/**
 * Conexión de Mercado Libre por empresa (025, Constitución II categoría 3):
 * la app es del OPERADOR (`MELI_CLIENT_ID/SECRET`), la cuenta la conecta cada
 * empresa por OAuth. Access (6 h) y refresh token cifrados AES-256-GCM.
 *
 * OJO con el refresh: es de UN SOLO USO y rota en cada renovación (ML solo
 * acepta el último emitido), así que se reescribe en el mismo update que el
 * access token. Y el grant nuevo de una cuenta invalida el anterior de la
 * misma app: por eso `ml_user_id` es único en la instancia — la misma cuenta
 * conectada en dos empresas dejaría a la primera sin token.
 */
export const meliIntegration = pgTable(
  "meli_integration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mlUserId: text("ml_user_id").notNull(),
    nickname: text("nickname"),
    /** Sitio de ML de la cuenta (MLA = Argentina): define el dominio de los enlaces. */
    siteId: text("site_id").notNull().default("MLA"),
    refreshTokenCipher: text("refresh_token_cipher").notNull(),
    refreshTokenIv: text("refresh_token_iv").notNull(),
    refreshTokenTag: text("refresh_token_tag").notNull(),
    accessTokenCipher: text("access_token_cipher"),
    accessTokenIv: text("access_token_iv"),
    accessTokenTag: text("access_token_tag"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    /** reconnect_required: ML rechazó el refresh (invalid_grant). */
    status: text("status", { enum: ["connected", "reconnect_required"] })
      .notNull()
      .default("connected"),
    /** false = conectada y sincronizada, pero el agente no la usa. */
    agentEnabled: boolean("agent_enabled").notNull().default(true),
    syncStatus: text("sync_status", { enum: ["idle", "running", "ok", "failed"] })
      .notNull()
      .default("idle"),
    syncStartedAt: timestamp("sync_started_at"),
    lastSyncAt: timestamp("last_sync_at"),
    /** Código estable propio (nunca el texto de ML). */
    lastSyncError: text("last_sync_error"),
    listingsCount: integer("listings_count").notNull().default(0),
    connectedBy: text("connected_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("meli_integration_org_uq").on(t.organizationId),
    uniqueIndex("meli_integration_ml_user_uq").on(t.mlUserId),
  ]
);

/**
 * Snapshot de las publicaciones ACTIVAS de la cuenta (025, D1). El agente
 * consulta ESTA tabla —nunca la API de ML en el turno—: filtra al instante,
 * no gasta cupo del proveedor y el Laboratorio queda aislado de la red por
 * construcción. La sync hace upsert por `(org, item_id)` y borra lo que dejó
 * de estar activo. Todo el texto viene saneado (es texto ajeno: DATO).
 */
export const meliListing = pgTable(
  "meli_listing",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Id de ML (MLA123…). */
    itemId: text("item_id").notNull(),
    title: text("title").notNull(),
    categoryId: text("category_id"),
    /** venta | alquiler | alquiler_temporario | null (no es un inmueble). */
    operation: text("operation"),
    /** Etiqueta tal como la publica ML («Departamento», «Casa», «PH»…). */
    propertyType: text("property_type"),
    price: doublePrecision("price"),
    currency: text("currency"),
    rooms: integer("rooms"),
    bedrooms: integer("bedrooms"),
    bathrooms: integer("bathrooms"),
    parking: integer("parking"),
    coveredArea: doublePrecision("covered_area"),
    totalArea: doublePrecision("total_area"),
    neighborhood: text("neighborhood"),
    city: text("city"),
    state: text("state"),
    /** Se guarda para el equipo; el agente NO la da por chat (AC2.5). */
    addressLine: text("address_line"),
    permalink: text("permalink"),
    thumbnail: text("thumbnail"),
    /** Características legibles («Pileta», «Apto mascotas: Sí», «Expensas: $ 45.000»). */
    features: jsonb("features").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    description: text("description"),
    /** `last_updated` de ML: si no cambió, la sync no vuelve a pedir la descripción. */
    mlUpdatedAt: timestamp("ml_updated_at"),
    syncedAt: timestamp("synced_at").notNull().defaultNow(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("meli_listing_org_item_uq").on(t.organizationId, t.itemId),
    index("meli_listing_org_op_idx").on(t.organizationId, t.operation),
  ]
);

/* ============================================================
 * Google Sheets por empresa (034)
 * ============================================================ */

/**
 * Conexión de Google Sheets (034): SEPARADA de la de Calendar (005) — otra
 * cuenta posible, otro permiso (`drive.file`: solo las planillas que la
 * empresa eligió con el selector de Google o que creó Vocero) y desconectar
 * una no toca la otra. Tokens cifrados como en 005.
 */
export const sheetsIntegration = pgTable(
  "sheets_integration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    accountEmail: text("account_email"),
    refreshTokenCipher: text("refresh_token_cipher").notNull(),
    refreshTokenIv: text("refresh_token_iv").notNull(),
    refreshTokenTag: text("refresh_token_tag").notNull(),
    accessTokenCipher: text("access_token_cipher"),
    accessTokenIv: text("access_token_iv"),
    accessTokenTag: text("access_token_tag"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    status: text("status", { enum: ["connected", "reconnect_required"] })
      .notNull()
      .default("connected"),
    /** Anotar comprobantes de transferencia en la planilla de destino. */
    receiptsEnabled: boolean("receipts_enabled").notNull().default(false),
    receiptsSpreadsheetId: text("receipts_spreadsheet_id"),
    receiptsSpreadsheetName: text("receipts_spreadsheet_name"),
    /** Pestaña de destino; los encabezados de su fila 1 son las columnas. */
    receiptsSheetTitle: text("receipts_sheet_title"),
    connectedBy: text("connected_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("sheets_integration_org_uq").on(t.organizationId)]
);

/**
 * Planilla de CONSULTA del agente (034, US3): una pestaña de una planilla
 * elegida por la empresa + para qué sirve. El agente lee la COPIA local
 * (`rows`), que se refresca si venció; el Laboratorio jamás sale a la red.
 * Todo el contenido es texto ajeno: DATO, nunca instrucción.
 */
export const sheetSource = pgTable(
  "sheet_source",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    spreadsheetId: text("spreadsheet_id").notNull(),
    spreadsheetName: text("spreadsheet_name").notNull(),
    sheetTitle: text("sheet_title").notNull(),
    /** «Para qué sirve» — lo escribe el propietario; guía al agente. */
    description: text("description").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    /** Copia: filas tal como se ven en la hoja (fila 1 = encabezados). */
    rows: jsonb("rows").$type<string[][]>().notNull().default(sql`'[]'::jsonb`),
    /** Filas de la hoja ANTES de recortar (para decir «se muestran N de M»). */
    rowCount: integer("row_count").notNull().default(0),
    truncated: boolean("truncated").notNull().default(false),
    fetchedAt: timestamp("fetched_at"),
    /** Código estable propio (`no_access`, `not_found`, `provider_error`…). */
    lastError: text("last_error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_source_org_sheet_uq").on(t.organizationId, t.spreadsheetId, t.sheetTitle),
  ]
);

/**
 * Comprobante de transferencia anotado (034, US2). La fila se RESERVA antes
 * de escribir en Google (`message_id` único: el mismo mensaje jamás genera
 * dos filas). Los valores van cifrados —son datos bancarios de un tercero—
 * y solo se conservan para reintentar un fallo.
 */
export const paymentReceipt = pgTable(
  "payment_receipt",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id, { onDelete: "cascade" }),
    contactId: text("contact_id"),
    status: text("status", { enum: ["pending", "recorded", "duplicate", "failed"] })
      .notNull()
      .default("pending"),
    /** sha256 de (n° de operación + importe): el mismo comprobante reenviado. */
    dedupKey: text("dedup_key"),
    spreadsheetId: text("spreadsheet_id"),
    sheetTitle: text("sheet_title"),
    valuesCipher: text("values_cipher"),
    valuesIv: text("values_iv"),
    valuesTag: text("values_tag"),
    /** Rango que devolvió Google al agregar la fila (`Comprobantes!A7:M7`). */
    updatedRange: text("updated_range"),
    /** Código estable propio del último fallo. */
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("payment_receipt_message_uq").on(t.messageId),
    index("payment_receipt_org_created_idx").on(t.organizationId, t.createdAt),
    index("payment_receipt_org_dedup_idx").on(t.organizationId, t.dedupKey),
  ]
);

/* ============================================================
 * 040 — Asistentes del usuario (Vocero como servidor MCP).
 * Prefijo `assistant_` para no confundir con el conector de 016, donde
 * Vocero es CLIENTE. Las tablas de la autorización (cliente, conexión,
 * código, token) son de PLATAFORMA —de una persona o una app, como
 * `user`/`session`—; la pertenencia a empresas vive en
 * `assistant_grant_org` (ver specs/040-crm-mcp-server/plan.md).
 * ============================================================ */

/** Switch «Permitir asistentes externos» por empresa. Sin fila = apagado. */
export const assistantSettings = pgTable("assistant_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  updatedByUserId: text("updated_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Cliente registrado por registro dinámico (RFC 7591). `id` = client_id. */
export const assistantClient = pgTable("assistant_client", {
  id: text("id").primaryKey(),
  /** Lo que mandó el cliente: DATO NO CONFIABLE (cualquiera se llama «Claude»). */
  clientName: text("client_name"),
  redirectUris: text("redirect_uris").array().notNull(),
  softwareId: text("software_id"),
  softwareVersion: text("software_version"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  /** NULL a las 24 h = nunca autorizado → el barrido lo borra. */
  lastAuthorizedAt: timestamp("last_authorized_at"),
});

/** La conexión: el permiso que UNA persona dio a UN cliente. */
export const assistantGrant = pgTable(
  "assistant_grant",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => assistantClient.id, { onDelete: "cascade" }),
    /** Derivada del retorno, no del nombre registrado (research D4). */
    clientLabel: text("client_label").notNull(),
    scope: text("scope").notNull().default("crm.read"),
    resource: text("resource").notNull(),
    /** Monotónica: active → revoked | expired; nunca vuelve. */
    status: text("status", { enum: ["active", "revoked", "expired"] })
      .notNull()
      .default("active"),
    revokedReason: text("revoked_reason", {
      enum: ["user", "owner", "password_change", "refresh_reuse", "code_reuse", "idle"],
    }),
    revokedByUserId: text("revoked_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at"),
    revokedAt: timestamp("revoked_at"),
  },
  (t) => [index("assistant_grant_user_status_idx").on(t.userId, t.status)]
);

/** Empresas incluidas en una conexión (elegidas en el consentimiento). */
export const assistantGrantOrg = pgTable(
  "assistant_grant_org",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    grantId: text("grant_id")
      .notNull()
      .references(() => assistantGrant.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.grantId, t.organizationId] }),
    index("assistant_grant_org_org_idx").on(t.organizationId, t.grantId),
  ]
);

/** Código de autorización: solo el hash, 5 min, un solo uso. */
export const assistantAuthCode = pgTable("assistant_auth_code", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => assistantClient.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  organizationIds: text("organization_ids").array().notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  resource: text("resource").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  /** La conexión creada al canjearlo (se revoca si el código se reusa). */
  grantId: text("grant_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/** Tokens de acceso y de renovación: solo SHA-256, nunca recuperables. */
export const assistantToken = pgTable(
  "assistant_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => assistantGrant.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["access", "refresh"] }).notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    /** Solo refresh: canjeado (rotación de un solo uso). */
    usedAt: timestamp("used_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("assistant_token_grant_idx").on(t.grantId)]
);

/** Registro de consultas por empresa (sin el contenido devuelto). */
export const assistantAccessLog = pgTable(
  "assistant_access_log",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    grantId: text("grant_id").references(() => assistantGrant.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    clientLabel: text("client_label").notNull(),
    tool: text("tool").notNull(),
    summary: text("summary").notNull(),
    outcome: text("outcome", { enum: ["ok", "denied", "error"] }).notNull(),
    reason: text("reason", {
      enum: ["not_authorized", "disabled", "not_owner", "invalid_args", "not_found", "rate_limited", "internal", "rejected"],
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("assistant_access_log_org_created_idx").on(t.organizationId, t.createdAt)]
);

/* ============================================================
 * Calendarios iCal de alquileres (051, constitución 1.16.0 cat. 7)
 * ============================================================ */

/**
 * Ajustes por empresa de los calendarios iCal (051): si el agente los
 * consulta y el enlace PROPIO de reservas del complejo (puede llevar
 * `{entrada}`, `{salida}` y `{huespedes}`). Las unidades van aparte.
 */
export const icalIntegration = pgTable(
  "ical_integration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    agentEnabled: boolean("agent_enabled").notNull().default(true),
    bookingUrl: text("booking_url"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ical_integration_org_uq").on(t.organizationId)]
);

/** Rango de noches ocupadas: `from` inclusivo, `to` = día de salida (exclusivo). */
export type IcalBusyRange = { from: string; to: string };

/**
 * Una unidad (cabaña, departamento) con el enlace `.ics` que exporta el
 * proveedor (Airbnb) y el SNAPSHOT de su última lectura (051). El enlace es
 * credencial (lleva la llave del feed): cifrado, jamás vuelve al cliente.
 * Del feed se guardan SOLO fechas: el texto de los eventos se descarta.
 * El turno del agente lee esta tabla, nunca la red.
 */
export const icalUnit = pgTable(
  "ical_unit",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    capacity: integer("capacity").notNull(),
    description: text("description"),
    /** Enlace propio de reservas de ESTA unidad (pisa el general). */
    bookingUrl: text("booking_url"),
    icalUrlCipher: text("ical_url_cipher").notNull(),
    icalUrlIv: text("ical_url_iv").notNull(),
    icalUrlTag: text("ical_url_tag").notNull(),
    /** Id de la publicación (sale de la URL): una unidad por publicación. */
    listingId: text("listing_id").notNull(),
    /** Host del feed (airbnb.com.ar…), para mostrarlo sin la llave. */
    feedHost: text("feed_host").notNull(),
    tokenLast4: text("token_last4"),
    position: integer("position").notNull().default(0),
    busyRanges: jsonb("busy_ranges").$type<IcalBusyRange[]>().notNull().default(sql`'[]'::jsonb`),
    /** Último día que cubre el feed (último fin de evento), o null. */
    horizonTo: text("horizon_to"),
    /** Último intento de lectura (bueno o malo). */
    fetchedAt: timestamp("fetched_at"),
    /** Última lectura buena: el snapshot vale desde acá. */
    lastOkAt: timestamp("last_ok_at"),
    /** Código propio (nunca texto del proveedor); null = la última anduvo. */
    lastError: text("last_error"),
    contentHash: text("content_hash"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ical_unit_org_listing_uq").on(t.organizationId, t.listingId),
    index("ical_unit_org_position_idx").on(t.organizationId, t.position),
    index("ical_unit_fetched_idx").on(t.fetchedAt),
  ]
);
