import type { WebhookValue } from "@/server/inbox/webhook";
import {
  applyTemplateCategoryEvent,
  applyTemplateStatusEvent,
} from "@/server/whatsapp/templates";

/**
 * Evento `message_template_status_update` (llega a nivel WABA: se enruta por
 * entry.id). Idempotente: re-aplicar el mismo estado no tiene efectos.
 */
export async function processTemplateStatusValue(
  wabaId: string | null,
  value: WebhookValue
): Promise<void> {
  await applyTemplateStatusEvent(wabaId, value);
}

/** Evento `template_category_update` (Meta recategorizó una plantilla). */
export async function processTemplateCategoryValue(
  wabaId: string | null,
  value: WebhookValue
): Promise<void> {
  await applyTemplateCategoryEvent(wabaId, value);
}
