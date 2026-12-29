import { and, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import { scoped } from "@/lib/db/tenant";
import { MAX_AD_TAG_RULES, adTag, adTagBase } from "@/lib/contact-origin";
import type { ConversationOrigin } from "@/lib/conversation-origin";
import { MAX_TAGS_PER_CONTACT } from "@/lib/tags";
import { publish } from "@/server/events/bus";

/**
 * Etiqueta por anuncio de Meta (056). Por defecto `meta-<id>-<título>`; una
 * empresa puede elegir la suya para un id y REEMPLAZA a la automática, también
 * en las conversaciones y contactos que ya llegaron por ese anuncio.
 */

const conv = schema.conversation;
// Funciones y no constantes: nada lee las tablas al importar el módulo.
const adRef = () => sql`${conv.igOrigin}->>'ref'`;
const isWaAd = () => sql`${conv.igOrigin}->>'kind' = 'ad' and ${conv.igOrigin}->>'channel' = 'whatsapp'`;

/** La etiqueta que deja este anuncio en esta empresa. Nunca lanza. */
export async function resolveAdTag(
  organizationId: string,
  origin: Pick<ConversationOrigin, "ref" | "detail">
): Promise<string | null> {
  const fallback = adTag(origin);
  if (!origin.ref) return fallback;
  try {
    const [rule] = await getDb()
      .select({ tag: schema.adTagRule.tag })
      .from(schema.adTagRule)
      .where(
        scoped(schema.adTagRule.organizationId, organizationId, eq(schema.adTagRule.adId, origin.ref))
      )
      .limit(1);
    return rule?.tag ?? fallback;
  } catch (err) {
    console.warn(
      "[anuncios] no se pudo leer la etiqueta propia:",
      err instanceof Error ? err.message : err
    );
    return fallback;
  }
}

type TagsColumn = typeof schema.conversation.tags | typeof schema.contact.tags;

/** ¿`t` es una de las etiquetas que hay que sacar? (`base` = `meta-<id>`) */
function isReplaced(base: string | null, previous: string | null): SQL {
  const parts: SQL[] = [];
  if (base) parts.push(sql`t = ${base}`, sql`starts_with(t, ${`${base}-`})`);
  if (previous) parts.push(sql`t = ${previous}`);
  return parts.length > 0 ? sql`(${sql.join(parts, sql` or `)})` : sql`false`;
}

/** Saca las reemplazadas y suma la nueva: sin duplicar, en orden y con el tope de 004. */
function swapTag(column: TagsColumn, tag: string, replaced: SQL): SQL {
  const kept = sql`array(select t from unnest(${column}) with ordinality as n(t, i) where not ${replaced} order by i)`;
  return sql`(select case when ${tag} = any(k.v) or cardinality(k.v) >= ${MAX_TAGS_PER_CONTACT} then k.v else k.v || ${tag}::text end from (select ${kept} as v) k)`;
}

export type AdSummary = {
  adId: string;
  /** Títulos con los que llegó gente, el más usado primero. */
  titles: string[];
  conversations: number;
  lastAt: string | null;
  /** La etiqueta elegida por la empresa, o `null` si usa la automática. */
  customTag: string | null;
  /** La automática (la del título más usado). */
  defaultTag: string;
};

const ADS_LISTED = 50;

/** Los anuncios que trajeron chats (los más recientes) más los que ya tienen etiqueta propia. */
export async function listAds(organizationId: string): Promise<AdSummary[]> {
  const db = getDb();
  const [rows, rules] = await Promise.all([
    db
      .select({
        adId: sql<string>`${adRef()}`,
        title: sql<string | null>`${conv.igOrigin}->>'detail'`,
        n: sql<string>`count(*)`,
        lastAt: sql<string | null>`max(${conv.igOrigin}->>'at')`,
      })
      .from(conv)
      .where(scoped(conv.organizationId, organizationId, eq(conv.isTest, false), isWaAd(), sql`${adRef()} is not null`))
      .groupBy(sql`1`, sql`2`)
      .orderBy(sql`3 desc`),
    db
      .select()
      .from(schema.adTagRule)
      .where(scoped(schema.adTagRule.organizationId, organizationId))
      .orderBy(desc(schema.adTagRule.createdAt)),
  ]);

  const customTags = new Map(rules.map((r) => [r.adId, r.tag]));
  const ads = new Map<string, AdSummary>();
  for (const row of rows) {
    const ad = ads.get(row.adId) ?? {
      adId: row.adId,
      titles: [],
      conversations: 0,
      lastAt: null,
      customTag: customTags.get(row.adId) ?? null,
      defaultTag: adTag({ ref: row.adId, detail: row.title }) ?? "",
    };
    if (row.title) ad.titles.push(row.title);
    ad.conversations += Number(row.n);
    if (row.lastAt && (!ad.lastAt || row.lastAt > ad.lastAt)) ad.lastAt = row.lastAt;
    ads.set(row.adId, ad);
  }
  const listed = [...ads.values()]
    .sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""))
    .filter((ad, i) => i < ADS_LISTED || ad.customTag);
  const waiting = rules
    .filter((r) => !ads.has(r.adId))
    .map((r) => ({
      adId: r.adId,
      titles: [],
      conversations: 0,
      lastAt: null,
      customTag: r.tag,
      defaultTag: adTag({ ref: r.adId }) ?? "",
    }));
  return [...waiting, ...listed];
}

export type SaveAdTagResult = { ok: true; conversations: number } | { ok: false; code: "limit" };

/**
 * Guarda la etiqueta propia de un anuncio y la aplica a lo que ya llegó: en
 * las conversaciones y contactos de ese anuncio reemplaza a la automática (y a
 * la propia anterior, si se está cambiando).
 */
export async function saveAdTag(
  organizationId: string,
  adId: string,
  tag: string
): Promise<SaveAdTagResult> {
  const result = await getDb().transaction(async (tx): Promise<SaveAdTagResult> => {
    // De a un cambio por empresa: el tope y la etiqueta anterior se leen firmes.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ad-tags:${organizationId}`}))`);
    const [previous] = await tx
      .select({ tag: schema.adTagRule.tag })
      .from(schema.adTagRule)
      .where(scoped(schema.adTagRule.organizationId, organizationId, eq(schema.adTagRule.adId, adId)))
      .limit(1);
    if (!previous) {
      const [total] = await tx
        .select({ n: count() })
        .from(schema.adTagRule)
        .where(scoped(schema.adTagRule.organizationId, organizationId));
      if ((total?.n ?? 0) >= MAX_AD_TAG_RULES) return { ok: false, code: "limit" };
    }
    await tx
      .insert(schema.adTagRule)
      .values({ id: newId("adTagRule"), organizationId, adId, tag })
      .onConflictDoUpdate({
        target: [schema.adTagRule.organizationId, schema.adTagRule.adId],
        set: { tag, updatedAt: new Date() },
      });

    const replaced = isReplaced(adTagBase(adId), previous?.tag ?? null);
    const automatic = isReplaced(adTagBase(adId), null);
    const hasAutomatic = (column: TagsColumn) =>
      sql`exists (select 1 from unnest(${column}) as n(t) where ${automatic})`;

    // El contacto antes que la conversación: se elige por la conversación.
    await tx
      .update(schema.contact)
      .set({ tags: swapTag(schema.contact.tags, tag, replaced), updatedAt: new Date() })
      .where(
        scoped(
          schema.contact.organizationId,
          organizationId,
          eq(schema.contact.isTest, false),
          sql`(${hasAutomatic(schema.contact.tags)} or ${schema.contact.id} in (
            select c.contact_id from conversation c
            where c.organization_id = ${organizationId} and c.is_test = false
              and c.ig_origin->>'kind' = 'ad' and c.ig_origin->>'channel' = 'whatsapp'
              and c.ig_origin->>'ref' = ${adId}))`
        )
      );
    const touched = await tx
      .update(conv)
      .set({
        tags: swapTag(conv.tags, tag, replaced),
        // Ya tiene su etiqueta: el completado del arranque no la vuelve a mirar.
        igOrigin: sql`case when ${adRef()} = ${adId} then ${conv.igOrigin} || '{"adTagged":true}'::jsonb else ${conv.igOrigin} end`,
      })
      .where(
        scoped(
          conv.organizationId,
          organizationId,
          eq(conv.isTest, false),
          sql`((${isWaAd()} and ${adRef()} = ${adId}) or ${hasAutomatic(conv.tags)})`
        )
      )
      .returning({ id: conv.id });
    return { ok: true, conversations: touched.length };
  });
  // Pueden ser miles: la Bandeja refresca la lista sin que viajen los ids.
  if (result.ok) publish(organizationId, { type: "conversations.updated", data: { conversationIds: [] } });
  return result;
}

/**
 * Vuelve a la etiqueta automática para los chats NUEVOS. Las que ya se
 * pusieron quedan (como las reglas por frase de 043): borrar la regla de un
 * anuncio terminado no puede llevarse la segmentación hecha.
 */
export async function deleteAdTag(organizationId: string, adId: string): Promise<boolean> {
  const rows = await getDb()
    .delete(schema.adTagRule)
    .where(scoped(schema.adTagRule.organizationId, organizationId, eq(schema.adTagRule.adId, adId)))
    .returning({ id: schema.adTagRule.id });
  return rows.length > 0;
}

const BACKFILL_CHUNK = 500;

/**
 * Completado al arrancar: los chats que llegaron por un anuncio antes de 056
 * reciben su etiqueta en la conversación y en el contacto. UNA vez por
 * conversación (`adTagged`): si el equipo la saca, no vuelve en el próximo
 * deploy. Las viejas `meta-<título>` quedan: puede haber campañas que las usen.
 * Nunca tumba el arranque.
 */
export async function backfillAdTags(): Promise<void> {
  try {
    const db = getDb();
    const rows = await db
      .select({
        id: conv.id,
        organizationId: conv.organizationId,
        contactId: conv.contactId,
        ref: sql<string | null>`${adRef()}`,
        detail: sql<string | null>`${conv.igOrigin}->>'detail'`,
      })
      .from(conv)
      .where(and(eq(conv.isTest, false), isWaAd(), sql`${conv.igOrigin}->>'adTagged' is null`));
    if (rows.length === 0) return;

    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = JSON.stringify([row.organizationId, row.ref, row.detail]);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    const nothing = sql`false`;
    for (const group of groups.values()) {
      const { organizationId, ref, detail } = group[0]!;
      for (let i = 0; i < group.length; i += BACKFILL_CHUNK) {
        const chunk = group.slice(i, i + BACKFILL_CHUNK);
        // Por tanda: si justo la empresa eligió otra etiqueta, se usa esa.
        const tag = await resolveAdTag(organizationId, { ref, detail });
        const ids = chunk.map((r) => r.id);
        await db.transaction(async (tx) => {
          if (tag) {
            await tx
              .update(schema.contact)
              .set({ tags: swapTag(schema.contact.tags, tag, nothing) })
              .where(
                scoped(
                  schema.contact.organizationId,
                  organizationId,
                  eq(schema.contact.isTest, false),
                  inArray(schema.contact.id, chunk.map((r) => r.contactId))
                )
              );
          }
          await tx
            .update(conv)
            .set({
              ...(tag ? { tags: swapTag(conv.tags, tag, nothing) } : {}),
              igOrigin: sql`${conv.igOrigin} || '{"adTagged":true}'::jsonb`,
            })
            .where(
              scoped(
                conv.organizationId,
                organizationId,
                inArray(conv.id, ids),
                // Si entre medio la completó otro camino, no se toca.
                sql`${conv.igOrigin}->>'adTagged' is null`
              )
            );
        });
      }
    }
    console.log(`[boot] etiquetas por anuncio: ${rows.length} conversación(es) completada(s)`);
  } catch (err) {
    console.warn(
      "[boot] etiquetas por anuncio: no se pudo completar:",
      err instanceof Error ? err.message : err
    );
  }
}
