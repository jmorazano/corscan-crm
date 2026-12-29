import { describe, expect, it } from "vitest";
import {
  META_ADS_TAG,
  adIdInput,
  adTag,
  adTagBase,
  adTagRuleInput,
  matchOriginRules,
  opensConversation,
  originMonth,
  originRuleInput,
  originTag,
  sanitizeRuleTag,
} from "@/lib/contact-origin";
import { tagRejection } from "@/lib/assistants/tagging";
import { MAX_TAG_LENGTH, sanitizeTags } from "@/lib/tags";
import { normalizeArrivedMinDays } from "@/server/campaigns/recipients";

/** 043: etiquetas de origen en el contacto — reglas puras. */
describe("043 · mes y etiqueta", () => {
  it("corta el mes en hora de Argentina, no en UTC", () => {
    // 1-nov 01:30 UTC = 31-oct 22:30 en Córdoba.
    expect(originMonth(new Date("2026-11-01T01:30:00Z"))).toBe("2026-10");
    expect(originMonth(new Date("2026-11-01T03:00:00Z"))).toBe("2026-11");
    expect(originTag(META_ADS_TAG, new Date("2026-10-11T12:00:00Z"))).toBe("meta-ads-2026-10");
  });

  it("una fecha inválida no rompe (usa ahora)", () => {
    expect(originMonth(new Date("x"))).toMatch(/^\d{4}-\d{2}$/);
  });

  it("sin mes, la base sola", () => {
    expect(originTag("qr-local", new Date(), false)).toBe("qr-local");
  });
});

describe("043 · etiqueta base de una regla", () => {
  it("minúsculas, sin tildes ni símbolos, espacios a guiones", () => {
    expect(sanitizeRuleTag("  #Google Ads ")).toBe("google-ads");
    expect(sanitizeRuleTag("Promoción Día!")).toBe("promocion-dia");
    expect(sanitizeRuleTag("--qr__")).toBe("qr");
    expect(sanitizeRuleTag("¡¡!!")).toBeNull();
  });

  it("con el mes entra en el tope de 004", () => {
    const base = sanitizeRuleTag("x".repeat(100))!;
    expect(originTag(base, new Date()).length).toBeLessThanOrEqual(MAX_TAG_LENGTH);
  });

  it("el formulario valida frase y etiqueta", () => {
    expect(originRuleInput.safeParse({ phrase: "vi el anuncio en Google", tag: "Google Ads" }).data).toEqual({
      phrase: "vi el anuncio en Google",
      tag: "google-ads",
      appendMonth: true,
    });
    expect(originRuleInput.safeParse({ phrase: "ab", tag: "x" }).success).toBe(false);
    expect(originRuleInput.safeParse({ phrase: "!!!!", tag: "x" }).success).toBe(false);
    expect(originRuleInput.safeParse({ phrase: "hola qr", tag: "???" }).success).toBe(false);
  });

  it("una marca corta entre paréntesis es una frase válida", () => {
    expect(originRuleInput.safeParse({ phrase: "(G)", tag: "google-ads" }).data).toEqual({
      phrase: "(G)",
      tag: "google-ads",
      appendMonth: true,
    });
    expect(originRuleInput.safeParse({ phrase: "G", tag: "x" }).success).toBe(false);
    expect(originRuleInput.safeParse({ phrase: "G!!", tag: "x" }).success).toBe(false);
    expect(originRuleInput.safeParse({ phrase: "(((", tag: "x" }).success).toBe(false);
    expect(originRuleInput.safeParse({ phrase: "( )", tag: "x" }).success).toBe(false);
  });
});

describe("043 · coincidencia de reglas", () => {
  const at = new Date("2026-10-22T21:20:00-03:00");
  const rules = [
    { phrase: "vi el anuncio en Google", tag: "google-ads", appendMonth: true },
    { phrase: "QR del local", tag: "qr-local", appendMonth: false },
  ];

  it("sin mayúsculas, tildes ni signos", () => {
    expect(
      matchOriginRules("Hola, VÍ el anuncio en google, y quiero ver el CRM funcionando.", rules, at)
    ).toEqual(["google-ads-2026-10"]);
    expect(matchOriginRules("vengo por el qr  del LOCAL!!", rules, at)).toEqual(["qr-local"]);
  });

  it("por palabras completas y sin texto no hay nada", () => {
    expect(matchOriginRules("vi el anuncio en googleplay", rules, at)).toEqual([]);
    expect(matchOriginRules("", rules, at)).toEqual([]);
    expect(matchOriginRules(null, rules, at)).toEqual([]);
  });

  it("varias reglas suman varias etiquetas, sin repetir", () => {
    const twice = [...rules, { phrase: "anuncio en google", tag: "google ads", appendMonth: true }];
    expect(matchOriginRules("vi el anuncio en Google por el QR del local", twice, at)).toEqual([
      "google-ads-2026-10",
      "qr-local",
    ]);
  });

  it("una frase con paréntesis los exige en el mensaje", () => {
    const mark = [{ phrase: "(G)", tag: "google-ads", appendMonth: false }];
    for (const text of ["Hola, quiero info (G)", "(g) hola", "info(G).", "info ( G )", "HOLA (Ǵ)!"]) {
      expect(matchOriginRules(text, mark, at)).toEqual(["google-ads"]);
    }
    for (const text of ["tengo el plan g", "(Google)", "(G", "G)", "(a)(g b)"]) {
      expect(matchOriginRules(text, mark, at)).toEqual([]);
    }
  });

  it("los paréntesis del mensaje no molestan a una frase sin paréntesis", () => {
    expect(matchOriginRules("Hola (vi el anuncio en Google)", rules, at)).toEqual(["google-ads-2026-10"]);
  });
});

describe("043 · el mensaje que abre la charla", () => {
  const at = new Date("2026-10-28T12:00:00Z");
  it("primero de la conversación o tras 24 h", () => {
    expect(opensConversation(null, at)).toBe(true);
    expect(opensConversation(new Date("2026-10-27T11:59:00Z"), at)).toBe(true);
    expect(opensConversation(new Date("2026-10-28T11:00:00Z"), at)).toBe(false);
  });
});

describe("043 · días del filtro de campaña", () => {
  it("1–365 enteros; lo demás es sin filtro", () => {
    expect(normalizeArrivedMinDays(15)).toBe(15);
    expect(normalizeArrivedMinDays("30")).toBe(30);
    for (const v of [0, -1, 366, 1.5, "", "abc", null, undefined]) {
      expect(normalizeArrivedMinDays(v)).toBeNull();
    }
  });
});

describe("056 · etiqueta por anuncio", () => {
  const CORDOBA = "120254979031180427";
  const BUENOS_AIRES = "120256093030970427";
  const TITLE = "🌲 Suite Premium para Parejas";

  it("meta-<id>-<título>: el mismo título en dos anuncios da dos etiquetas", () => {
    expect(adTag({ detail: TITLE, ref: CORDOBA })).toBe("meta-120254979031180427-suite-premium-para-parejas");
    expect(adTag({ detail: TITLE, ref: BUENOS_AIRES })).toBe("meta-120256093030970427-suite-premium-para-parejas");
  });

  it("entra en el tope sin cortar una palabra y sobrevive al saneo de etiquetas", () => {
    const tag = adTag({ detail: "Relevamiento con dron y fotogrametría para obras en Córdoba capital", ref: CORDOBA })!;
    expect(tag).toBe("meta-120254979031180427-relevamiento-con-dron-y-fotogrametria");
    expect(tag.length).toBeLessThanOrEqual(MAX_TAG_LENGTH);
    expect(sanitizeTags([tag])).toEqual([tag]);
  });

  it("sin título, solo el id; sin id, el título; sin nada, null", () => {
    expect(adTag({ detail: null, ref: CORDOBA })).toBe(`meta-${CORDOBA}`);
    expect(adTag({ detail: "🌲🌲", ref: CORDOBA })).toBe(`meta-${CORDOBA}`);
    expect(adTag({ detail: TITLE, ref: null })).toBe("meta-suite-premium-para-parejas");
    expect(adTag({ detail: null, ref: null })).toBeNull();
    expect(adTag({ detail: "ADS 2026 10", ref: null })).toBeNull();
  });

  it("toda etiqueta automática empieza con la base del anuncio (así se reemplaza)", () => {
    for (const detail of [TITLE, null, "x".repeat(200)]) {
      expect(adTag({ detail, ref: CORDOBA })!.startsWith(adTagBase(CORDOBA)!)).toBe(true);
    }
    expect(adTagBase(null)).toBeNull();
  });

  it("valida el ID y sanea la etiqueta elegida", () => {
    expect(adIdInput.safeParse(` ${CORDOBA} `).data).toBe(CORDOBA);
    for (const bad of ["", "12", "abc120254979031180427", "1202 5497"]) {
      expect(adIdInput.safeParse(bad).success).toBe(false);
    }
    expect(adTagRuleInput.parse({ tag: "Meta Córdoba Santa Fe" })).toEqual({ tag: "meta-cordoba-santa-fe" });
    expect(adTagRuleInput.safeParse({ tag: "🌲" }).success).toBe(false);
  });

  it("Claude puede usar la etiqueta del anuncio, pero no una con un teléfono", () => {
    expect(tagRejection(`meta-${CORDOBA}-suite-premium`)).toBeNull();
    expect(tagRejection("meta-5493511234567")).not.toBeNull();
    expect(tagRejection(`meta-${CORDOBA}-3511234567`)).not.toBeNull();
  });
});
