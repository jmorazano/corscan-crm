import { z } from "zod";
import { normalizeForMatch } from "@/lib/follow-up";
import { MAX_TAG_LENGTH } from "@/lib/tags";
import { toLocalParts } from "@/lib/time";

/**
 * Etiquetas de origen en el CONTACTO (043) — PURO.
 *
 * Las campañas (004) eligen destinatarios por etiquetas del contacto; el
 * origen de un anuncio (035) vive en la conversación. Para poder retomar «a
 * los que llegaron por el anuncio de octubre», el origen deja además una
 * etiqueta canal + mes en el contacto:
 * - anuncio Click-to-WhatsApp de Meta → `meta-ads-AAAA-MM` (mes del clic) y,
 *   además, una etiqueta POR ANUNCIO: `meta-<id>-<título>` (`adTag`) o la que
 *   la empresa haya elegido para ese id (056, `ad_tag_rule`);
 * - regla por frase de la empresa («vi el anuncio en Google» → `google-ads`),
 *   con el mes por defecto: Google no manda `referral`, solo llega el texto
 *   precargado del enlace `wa.me`.
 *
 * El mes se corta en hora de Argentina: un clic del 31 a las 23 h es de ese
 * mes, no del siguiente (UTC).
 */

export const ORIGIN_TIMEZONE = "America/Argentina/Cordoba";

/** Base de la etiqueta que deja un anuncio de Meta en el contacto. */
export const META_ADS_TAG = "meta-ads";

/** `-AAAA-MM` ocupa 8: la base deja lugar para que entre en el tope de 004. */
export const ORIGIN_TAG_BASE_MAX = MAX_TAG_LENGTH - 8;
export const ORIGIN_PHRASE_MIN = 3;
export const ORIGIN_PHRASE_MAX = 80;
export const MAX_ORIGIN_RULES = 20;

/** Una charla se «abre» si el cliente no escribía hace 24 h (o nunca). */
export const OPENING_GAP_MS = 24 * 60 * 60_000;

/** Prefijo de la etiqueta por anuncio (`meta-<id>-<título>`, 056). */
export const META_AD_TAG_PREFIX = "meta-";
/** Los ids reales tienen 17–18 dígitos; el tope deja lugar para el título. */
const AD_ID_IN_TAG_MAX = 30;

/** Reglas «ID de anuncio → etiqueta» por empresa (056). */
export const MAX_AD_TAG_RULES = 100;

/**
 * Parte fija de la etiqueta automática de un anuncio: `meta-<id>`. Es lo que
 * permite reconocer (y reemplazar) TODAS las etiquetas automáticas de un
 * anuncio, tenga las versiones de título que tenga. `null` sin id.
 */
export function adTagBase(ref: string | null | undefined): string | null {
  const id = ref?.replace(/[^0-9a-z]/gi, "").toLowerCase().slice(-AD_ID_IN_TAG_MAX);
  return id ? `${META_AD_TAG_PREFIX}${id}` : null;
}

/**
 * Etiqueta POR ANUNCIO por defecto (056): `meta-<id>-<título abreviado>`. El id
 * va primero porque dos anuncios pueden tener el mismo título (el mismo aviso
 * en dos conjuntos). Sin título, solo `meta-<id>`; sin id, `meta-<título>`.
 * `null` si el origen no trae ninguno de los dos.
 */
export function adTag(origin: { detail?: string | null; ref?: string | null }): string | null {
  const base = adTagBase(origin.ref);
  if (base) {
    const slug = origin.detail
      ? slugForTag(origin.detail, MAX_TAG_LENGTH - base.length - 1)
      : null;
    return slug ? `${base}-${slug}` : base;
  }
  const slug = origin.detail
    ? slugForTag(origin.detail, MAX_TAG_LENGTH - META_AD_TAG_PREFIX.length)
    : null;
  // Un título no puede imitar la etiqueta del mes.
  return slug && !/^ads-\d{4}-\d{2}$/.test(slug) ? `${META_AD_TAG_PREFIX}${slug}` : null;
}

/** El id de un anuncio tal como lo muestra el Administrador de anuncios. */
export const adIdInput = z
  .string()
  .trim()
  .regex(/^\d{6,30}$/, "El ID del anuncio son solo números (lo ves en el Administrador de anuncios).");

/** Etiqueta propia para un anuncio: reemplaza a la automática. */
export const adTagRuleInput = z
  .object({ tag: z.string().trim().min(1, "Escribí una etiqueta.").max(120) })
  .transform((v, ctx) => {
    const tag = sanitizeRuleTag(v.tag, MAX_TAG_LENGTH);
    if (!tag) {
      ctx.addIssue({ code: "custom", path: ["tag"], message: "La etiqueta necesita letras o números." });
      return z.NEVER;
    }
    return { tag };
  });

/** Abrevia sin cortar una palabra al medio (si la primera ya no entra, la corta). */
function slugForTag(text: string, max: number): string | null {
  const full = sanitizeRuleTag(text, Number.MAX_SAFE_INTEGER);
  if (!full) return null;
  if (full.length <= max) return full;
  const cut = full.slice(0, max + 1);
  const lastDash = cut.lastIndexOf("-");
  const slug = (lastDash > 0 ? cut.slice(0, lastDash) : full.slice(0, max)).replace(/[-_]+$/g, "");
  return slug || null;
}

/** `AAAA-MM` del instante en la zona dada. */
export function originMonth(at: Date, timeZone: string = ORIGIN_TIMEZONE): string {
  const when = Number.isNaN(at.getTime()) ? new Date() : at;
  const p = toLocalParts(timeZone, when);
  return `${p.year}-${String(p.month).padStart(2, "0")}`;
}

/** La etiqueta que queda en el contacto: base sola o base + mes. */
export function originTag(
  base: string,
  at: Date,
  appendMonth = true,
  timeZone: string = ORIGIN_TIMEZONE
): string {
  return appendMonth ? `${base}-${originMonth(at, timeZone)}` : base;
}

/**
 * Etiqueta base de una regla: minúsculas, sin tildes, espacios → guiones,
 * solo `[a-z0-9-_]`, sin guiones sueltos en los bordes. `null` si no queda
 * nada.
 */
export function sanitizeRuleTag(raw: string, max: number = ORIGIN_TAG_BASE_MAX): string | null {
  const tag = raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/^#+/, "")
    .replace(/[\s.]+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, max)
    .replace(/[-_]+$/g, "");
  return tag || null;
}

/** Frase tal como se compara: sin mayúsculas, tildes ni puntuación. */
export function normalizeOriginText(text: string): string {
  return normalizeForMatch(text).replace(/\s+/g, " ");
}

/**
 * Los paréntesis son el único signo que cuenta, y solo si la frase los trae:
 * sirven de marca corta en el texto precargado de un enlace («Hola (G)»), que
 * sin ellos sería una letra suelta y coincidiría con cualquier «plan g».
 */
const HAS_PARENS = /[()]/;

/** Como `normalizeOriginText`, con cada paréntesis como palabra: `Info (G).` → `info ( g )`. */
function normalizeKeepingParens(text: string): string {
  return text
    .split(/([()])/)
    .map((part) => (part === "(" || part === ")" ? part : normalizeOriginText(part)))
    .filter(Boolean)
    .join(" ");
}

export const originRuleInput = z
  .object({
    phrase: z.string().trim().min(ORIGIN_PHRASE_MIN).max(ORIGIN_PHRASE_MAX),
    tag: z.string().trim().min(1).max(80),
    appendMonth: z.boolean().default(true),
  })
  .transform((v, ctx) => {
    const tag = sanitizeRuleTag(v.tag);
    if (!tag) {
      ctx.addIssue({ code: "custom", path: ["tag"], message: "La etiqueta necesita letras o números." });
      return z.NEVER;
    }
    const minLength = HAS_PARENS.test(v.phrase) ? 1 : ORIGIN_PHRASE_MIN;
    if (normalizeOriginText(v.phrase).length < minLength) {
      ctx.addIssue({ code: "custom", path: ["phrase"], message: "La frase necesita letras o números." });
      return z.NEVER;
    }
    return { phrase: v.phrase.replace(/\s+/g, " "), tag, appendMonth: v.appendMonth };
  });

export type OriginRuleInput = z.output<typeof originRuleInput>;

export type OriginRule = { phrase: string; tag: string; appendMonth: boolean };

/**
 * Las etiquetas que dejan las reglas que coinciden con el texto (todas, sin
 * repetir). Coincidencia por palabras completas: «google» no coincide con
 * «googleado». Una frase con paréntesis los exige en el texto: «(G)» coincide
 * con «info (g).» y no con «plan g».
 */
export function matchOriginRules(
  text: string | null | undefined,
  rules: readonly OriginRule[],
  at: Date,
  timeZone: string = ORIGIN_TIMEZONE
): string[] {
  if (!text) return [];
  const haystack = ` ${normalizeOriginText(text)} `;
  if (!haystack.trim()) return [];
  const haystackWithParens = ` ${normalizeKeepingParens(text)} `;
  const tags = new Set<string>();
  for (const rule of rules) {
    const withParens = HAS_PARENS.test(rule.phrase);
    const needle = withParens ? normalizeKeepingParens(rule.phrase) : normalizeOriginText(rule.phrase);
    const base = sanitizeRuleTag(rule.tag);
    if (!needle || !base) continue;
    if ((withParens ? haystackWithParens : haystack).includes(` ${needle} `)) {
      tags.add(originTag(base, at, rule.appendMonth, timeZone));
    }
  }
  return [...tags];
}

/**
 * ¿Este mensaje abre la charla? El primero de la conversación o el primero
 * tras 24 h sin mensajes del cliente: el texto precargado de un `wa.me`
 * siempre es ese, y así una frase dicha en medio de una charla no etiqueta.
 */
export function opensConversation(previousInboundAt: Date | null, at: Date): boolean {
  if (!previousInboundAt) return true;
  return at.getTime() - previousInboundAt.getTime() >= OPENING_GAP_MS;
}

/** Ejemplo de la etiqueta que deja una regla (para la pantalla). */
export function originTagExample(rule: OriginRule, now: Date = new Date()): string {
  const base = sanitizeRuleTag(rule.tag) ?? "";
  return base ? originTag(base, now, rule.appendMonth) : "";
}
