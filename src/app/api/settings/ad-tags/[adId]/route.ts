import { apiError, parseBody, withOwner } from "@/lib/api";
import { MAX_AD_TAG_RULES, adIdInput, adTagRuleInput } from "@/lib/contact-origin";
import { deleteAdTag, saveAdTag } from "@/server/ad-tag-rules";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ adId: string }> };

/** Elige la etiqueta de un anuncio y la aplica a los chats que ya trajo (056). */
export const PUT = withOwner(async (session, req: Request, ctx: Params) => {
  const adId = adIdInput.safeParse((await ctx.params).adId);
  if (!adId.success) {
    return apiError(422, "invalid_ad_id", adId.error.issues[0]?.message ?? "ID de anuncio inválido");
  }
  const body = await parseBody(req, adTagRuleInput);
  if (!body.ok) return body.response;
  const result = await saveAdTag(session.organizationId, adId.data, body.data.tag);
  if (!result.ok) {
    return apiError(409, "limit", `Hasta ${MAX_AD_TAG_RULES} anuncios con etiqueta propia.`);
  }
  return Response.json({ adId: adId.data, tag: body.data.tag, conversations: result.conversations });
});

/** Vuelve a la automática para los chats nuevos; las ya puestas quedan. */
export const DELETE = withOwner(async (session, _req: Request, ctx: Params) => {
  const { adId } = await ctx.params;
  if (!(await deleteAdTag(session.organizationId, adId))) {
    return apiError(404, "not_found", "Ese anuncio no tiene una etiqueta propia");
  }
  return Response.json({ ok: true });
});
