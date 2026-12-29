import { withOwner } from "@/lib/api";
import { listAds } from "@/server/ad-tag-rules";

export const dynamic = "force-dynamic";

/** Anuncios de Meta que trajeron chats y la etiqueta de cada uno (056). */
export const GET = withOwner(async (session) => {
  return Response.json({ ads: await listAds(session.organizationId) });
});
