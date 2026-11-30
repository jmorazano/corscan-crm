import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { scoped } from "@/lib/db/tenant";
import { isPaymentReceiptSummary, PAYMENT_RECEIPT_TAG } from "@/lib/payment-receipt-tag";
import { confirmPaymentReceipt } from "@/lib/ai/receipt";
import type { ReceiptOutcome } from "@/lib/sheets";
import { getAiConfig } from "@/server/ai/credentials";
import { publish } from "@/server/events/bus";

async function receiptOptionEnabled(organizationId: string): Promise<boolean> {
  const profile = await getDb()
    .select({ enabled: schema.agentProfile.tagPaymentReceipts })
    .from(schema.agentProfile)
    .where(scoped(schema.agentProfile.organizationId, organizationId))
    .limit(1);
  return profile[0]?.enabled === true;
}

/**
 * ¿El adjunto es la prueba de un pago hecho? Lo usan la etiqueta (049) y el
 * acuse (CRM-6), que solo existen con «Etiquetar comprobantes de pago»
 * encendido. Devuelve el veredicto para guardar en `message.details`:
 *
 * - `true`: la planilla (034) ya lo leyó completo y lo anotó, o la segunda
 *   lectura dice que sí.
 * - `false`: la descripción no parece un comprobante, o la parece pero la
 *   segunda lectura dice que no (la captura de la configuración que nombra
 *   comprobantes, Distrito 30-nov-2026).
 * - `null`: opción apagada, o la segunda lectura falló → decide la
 *   descripción, como antes. Nunca lanza.
 */
export async function paymentReceiptVerdict(input: {
  organizationId: string;
  messageId: string;
  summary: string;
  outcome: ReceiptOutcome | null;
  media: { bytes: Buffer; mimeType: string; fileName?: string | null };
}): Promise<boolean | null> {
  try {
    if (!(await receiptOptionEnabled(input.organizationId))) return null;
    if (input.outcome === "recorded" || input.outcome === "duplicate") return true;
    if (!isPaymentReceiptSummary(input.summary)) return false;
    const config = await getAiConfig(input.organizationId);
    if (!config) return null;
    const result = await confirmPaymentReceipt(config, input.media);
    if (!result.ok) {
      console.warn(`[medios] segunda lectura del comprobante ${input.messageId} falló (${result.error})`);
      return null;
    }
    return result.isReceipt;
  } catch (err) {
    console.warn(
      `[medios] segunda lectura del comprobante ${input.messageId}:`,
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/**
 * Etiqueta la conversación cuando el cliente manda un comprobante de pago
 * (049), si la empresa lo activó. Corre en la ingesta del adjunto: nunca lanza,
 * porque una etiqueta no puede dejar mudo al agente.
 *
 * `verdict`: el de `paymentReceiptVerdict`; sin veredicto (`null`) decide la
 * descripción.
 */
export async function tagIfPaymentReceipt(input: {
  organizationId: string;
  conversationId: string;
  summary: string;
  verdict: boolean | null;
}): Promise<void> {
  try {
    const isReceipt = input.verdict ?? isPaymentReceiptSummary(input.summary);
    if (!isReceipt) return;
    if (!(await receiptOptionEnabled(input.organizationId))) return;

    const db = getDb();

    const tagged = await db
      .update(schema.conversation)
      .set({
        tags: sql`(select array(select distinct unnest(${schema.conversation.tags} || array[${PAYMENT_RECEIPT_TAG}]::text[])))`,
        updatedAt: new Date(),
      })
      .where(
        scoped(
          schema.conversation.organizationId,
          input.organizationId,
          and(
            eq(schema.conversation.id, input.conversationId),
            eq(schema.conversation.isTest, false),
            sql`not (${PAYMENT_RECEIPT_TAG} = any(${schema.conversation.tags}))`
          )
        )
      )
      .returning({ id: schema.conversation.id });
    if (tagged.length === 0) return;

    publish(input.organizationId, {
      type: "conversations.updated",
      data: { conversationIds: [input.conversationId] },
    });
  } catch (err) {
    console.warn(
      `[medios] no se pudo etiquetar el comprobante en ${input.conversationId}:`,
      err instanceof Error ? err.message : err
    );
  }
}
