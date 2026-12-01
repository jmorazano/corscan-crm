import { after } from "next/server";
import { getEnv } from "@/lib/env";
import {
  isValidSignature,
  isValidWebhookToken,
  type WebhookPayload,
} from "@/server/inbox/webhook";
import { processMessagesValue } from "@/server/inbox/ingest";
import {
  processEchoesValue,
  processHistoryValue,
  processStateSyncValue,
} from "@/server/inbox/history";
import {
  processTemplateCategoryValue,
  processTemplateStatusValue,
} from "@/server/whatsapp/template-events";
import { describeWebhookPayload } from "@/lib/webhook-trace";

/**
 * Webhook público de WhatsApp (contrato webhook.md).
 * Capa 1: el segmento [webhookToken] debe coincidir (si no → 404 sin efectos).
 * Capa 2: firma x-hub-signature-256 solo si META_APP_SECRET está configurado.
 * El POST siempre responde 200 tras validar; el procesamiento va en after().
 */
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ webhookToken: string }> };

export async function GET(req: Request, { params }: Params) {
  const { webhookToken } = await params;
  const env = getEnv();
  if (!isValidWebhookToken(webhookToken, env.META_WEBHOOK_VERIFY_TOKEN)) {
    return new Response(null, { status: 404 });
  }

  const url = new URL(req.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  if (mode === "subscribe" && token === env.META_WEBHOOK_VERIFY_TOKEN) {
    return new Response(challenge ?? "", { status: 200 });
  }
  return new Response(null, { status: 403 });
}

export async function POST(req: Request, { params }: Params) {
  const { webhookToken } = await params;
  const env = getEnv();
  if (!isValidWebhookToken(webhookToken, env.META_WEBHOOK_VERIFY_TOKEN)) {
    return new Response(null, { status: 404 });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-hub-signature-256");
  if (!isValidSignature(rawBody, signature, env.META_APP_SECRET)) {
    return new Response(null, { status: 401 });
  }

  let payload: WebhookPayload;
  try {
    payload = JSON.parse(rawBody) as WebhookPayload;
  } catch {
    // body ilegible: 200 igualmente (Meta reintenta y termina desactivando)
    return Response.json({ received: true });
  }

  // Rastro de lo que no es tráfico de mensajes (historial, agenda, estado de
  // la cuenta y campos que el CRM aún no procesa): tipo, número y tamaño.
  try {
    const trace = describeWebhookPayload(payload, rawBody.length);
    if (trace) console.info(trace);
  } catch {
    // El rastro es accesorio: nunca tumba el webhook.
  }

  after(async () => {
    try {
      await processPayload(payload);
    } catch (err) {
      console.error("[webhook] error procesando payload:", err);
    }
  });

  return Response.json({ received: true });
}

/**
 * Aislamiento de fallos por change (US2): con una sola app de Meta, un POST
 * puede batchear entries de VARIAS WABAs (varias organizaciones). Ya se
 * respondió 200 — Meta no reintenta — así que si el change de la org A
 * revienta, los demás DEBEN procesarse igual: sin este try/catch por change,
 * el fallo de una org perdería en silencio mensajes de otra inocente.
 */
async function processPayload(payload: WebhookPayload): Promise<void> {
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (!change.value) continue;
      try {
        if (change.field === "messages") {
          await processMessagesValue(change.value);
        } else if (change.field === "message_template_status_update") {
          await processTemplateStatusValue(entry.id ?? null, change.value);
        } else if (change.field === "template_category_update") {
          await processTemplateCategoryValue(entry.id ?? null, change.value);
        } else if (change.field === "history") {
          // 017: historial del celular (coexistence) — camino propio.
          await processHistoryValue(change.value);
        } else if (change.field === "smb_message_echoes") {
          await processEchoesValue(change.value);
        } else if (change.field === "smb_app_state_sync") {
          await processStateSyncValue(change.value);
        }
        // otros fields: ignorar sin error
      } catch (err) {
        console.error(
          `[webhook] error procesando change (entry=${entry.id ?? "?"}, ` +
            `field=${change.field ?? "?"}); se continúa con el resto:`,
          err
        );
      }
    }
  }
}
