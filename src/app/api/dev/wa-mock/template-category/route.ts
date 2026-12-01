import { z } from "zod";
import { mockGuard } from "@/lib/dev-guard";
import { apiError, parseBody } from "@/lib/api";
import { getWaMockState } from "@/server/dev/wa-mock-state";
import {
  buildTemplateCategoryPayload,
  deliverToWebhook,
} from "@/server/dev/wa-mock-inbound";

export const dynamic = "force-dynamic";

/**
 * «Meta» recategoriza una plantilla del mock (p. ej. UTILITY → MARKETING).
 * Siempre queda en la lista del sync; con `webhook: true` además manda el
 * evento `template_category_update`.
 */
const bodySchema = z.object({
  wabaId: z.string().min(1),
  name: z.string().min(1),
  language: z.string().min(1),
  category: z.enum(["UTILITY", "MARKETING", "AUTHENTICATION"]),
  webhook: z.boolean().optional(),
});

export async function POST(req: Request) {
  const guard = mockGuard();
  if (guard) return guard;

  const body = await parseBody(req, bodySchema);
  if (!body.ok) return body.response;

  const tpl = getWaMockState().templates.find(
    (t) => t.name === body.data.name && t.language === body.data.language
  );
  if (!tpl) return apiError(404, "not_found", "Plantilla inexistente en el mock");
  const previous = tpl.category;
  tpl.previousCategory = previous;
  tpl.category = body.data.category;

  if (!body.data.webhook) return Response.json({ updated: true, previous });
  const res = await deliverToWebhook(
    buildTemplateCategoryPayload({
      wabaId: body.data.wabaId,
      name: tpl.name,
      language: tpl.language,
      templateId: tpl.id,
      previousCategory: previous,
      newCategory: body.data.category,
    })
  );
  return res.ok
    ? Response.json({ updated: true, previous, delivered: true })
    : apiError(502, "webhook_error", `El webhook respondió ${res.status}`);
}
