import { createHmac } from "node:crypto";
import { getEnv } from "@/lib/env";
import { nextN } from "@/server/dev/wa-mock-state";

/**
 * Construye un payload real de Meta y lo entrega al webhook público por
 * loopback (127.0.0.1: mismo proceso, sin salir a la red). Se firma con el
 * META_APP_SECRET real si está configurado — así el self-test ejercita la
 * capa 2 de verdad.
 */
export async function deliverToWebhook(payload: unknown): Promise<Response> {
  const env = getEnv();
  const raw = JSON.stringify(payload);
  const port = process.env.PORT ?? "3000";
  const url = `http://127.0.0.1:${port}/api/webhooks/wa/${env.META_WEBHOOK_VERIFY_TOKEN}`;

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (env.META_APP_SECRET) {
    const sig = createHmac("sha256", env.META_APP_SECRET)
      .update(raw, "utf8")
      .digest("hex");
    headers["x-hub-signature-256"] = `sha256=${sig}`;
  }
  return fetch(url, { method: "POST", headers, body: raw });
}

const MEDIA_KEYS = new Set(["image", "audio", "video", "document", "sticker"]);
const DEFAULT_MEDIA_MIME: Record<string, string> = {
  image: "image/jpeg",
  audio: "audio/ogg",
  video: "video/mp4",
  document: "application/pdf",
  sticker: "image/webp",
};

export function buildInboundPayload(input: {
  wabaId: string;
  phoneNumberId: string;
  from: string;
  name?: string;
  type?: string;
  text?: string;
  /** 020: id del binario que sirve el propio mock (`mediamock_*`). */
  mediaId?: string;
  mediaMime?: string;
  /** 026: nombre del documento, como lo manda Meta. */
  filename?: string;
  waMessageId?: string;
  timestamp?: number;
  /** 035: `referral` de un anuncio Click-to-WhatsApp, tal cual lo manda Meta. */
  referral?: unknown;
  /** 038: `type: "reaction"` — wamid del mensaje reaccionado y el emoji ("" = la quita). */
  reactTo?: string;
  emoji?: string;
  /**
   * 054: `type: "contacts"` — las tarjetas CRUDAS, como las manda Meta (o
   * malformadas, para el camino infeliz). Sin esto va una de ejemplo.
   */
  contacts?: unknown;
}) {
  const type = input.type ?? "text";
  const message: Record<string, unknown> = {
    from: input.from,
    id: input.waMessageId ?? `wamid.mock.in.${nextN()}`,
    timestamp: String(input.timestamp ?? Math.floor(Date.now() / 1000)),
    type,
  };
  if (type === "text") message.text = { body: input.text ?? "hola" };
  if (input.referral !== undefined) message.referral = input.referral;
  if (type === "contacts") {
    message.contacts = input.contacts ?? [
      {
        name: { formatted_name: "Contacto de Prueba", first_name: "Contacto" },
        phones: [{ phone: "+54 9 351 555-0100", wa_id: "5493515550100", type: "CELL" }],
      },
    ];
  }
  if (type === "reaction") {
    message.reaction = { message_id: input.reactTo ?? "", emoji: input.emoji ?? "👍" };
  }
  // 020: el sobre del adjunto va en la clave del tipo, igual que el real.
  if (MEDIA_KEYS.has(type)) {
    message[type] = {
      id: input.mediaId ?? `mediamock_${type}_${nextN()}`,
      mime_type: input.mediaMime ?? DEFAULT_MEDIA_MIME[type] ?? "application/octet-stream",
      sha256: "mock",
      ...(input.text ? { caption: input.text } : {}),
      ...(type === "document" ? { filename: input.filename ?? "documento.pdf" } : {}),
    };
  }

  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: input.wabaId,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "5215500000000",
                phone_number_id: input.phoneNumberId,
              },
              contacts: [
                {
                  profile: { name: input.name ?? "Cliente" },
                  wa_id: input.from,
                },
              ],
              messages: [message],
            },
          },
        ],
      },
    ],
  };
}

export function buildStatusPayload(input: {
  wabaId: string;
  phoneNumberId: string;
  waMessageId: string;
  status: string;
  recipientId?: string;
  /** 010: texto de error para status=failed (imita statuses[].errors). */
  error?: string;
}) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: input.wabaId,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "5215500000000",
                phone_number_id: input.phoneNumberId,
              },
              statuses: [
                {
                  id: input.waMessageId,
                  status: input.status,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  recipient_id: input.recipientId ?? "5215511111111",
                  ...(input.error
                    ? { errors: [{ code: 131049, message: input.error }] }
                    : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export function buildTemplateStatusPayload(input: {
  wabaId: string;
  name: string;
  language: string;
  event: "APPROVED" | "REJECTED";
  reason?: string;
  templateId?: string;
}) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: input.wabaId,
        changes: [
          {
            field: "message_template_status_update",
            value: {
              event: input.event,
              message_template_id: input.templateId ?? `tplmock_${nextN()}`,
              message_template_name: input.name,
              message_template_language: input.language,
              reason: input.reason ?? null,
            },
          },
        ],
      },
    ],
  };
}

/** Evento `template_category_update` (Meta recategorizó una plantilla). */
export function buildTemplateCategoryPayload(input: {
  wabaId: string;
  name: string;
  language: string;
  templateId?: string;
  previousCategory: string;
  newCategory: string;
}) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: input.wabaId,
        changes: [
          {
            field: "template_category_update",
            value: {
              message_template_id: input.templateId ?? `tplmock_${nextN()}`,
              message_template_name: input.name,
              message_template_language: input.language,
              previous_category: input.previousCategory,
              new_category: input.newCategory,
            },
          },
        ],
      },
    ],
  };
}
