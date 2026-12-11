import { describe, expect, it } from "vitest";
import {
  previewValuesFor,
  promotionalExamples,
  resolveExamples,
  sampleValuesFor,
} from "@/lib/template-body";
import { parseExamples } from "@/lib/template-examples-form";

/**
 * Fix dic-2026: Meta decide la categoría de una plantilla leyendo el cuerpo
 * CON los ejemplos de las variables. El CRM mandaba «una promo especial» en
 * todo texto libre y avisos de pago de Altos pasaban a Marketing.
 */
describe("resolveExamples", () => {
  it("texto libre exige un ejemplo escrito", () => {
    const r = resolveExamples(["contact_name", "free_text"], ["", "  "]);
    expect(r).toMatchObject({ ok: false, index: 1 });
    expect(!r.ok && r.error).toContain("{{2}}");
  });

  it("sin ejemplos en absoluto también falla si hay texto libre", () => {
    expect(resolveExamples(["free_text"], undefined)).toMatchObject({ ok: false, index: 0 });
  });

  it("los automáticos usan la muestra del catálogo; el libre, lo escrito (recortado)", () => {
    expect(
      resolveExamples(["contact_name", "free_text", "org_name"], ["", " $45.000 ", ""])
    ).toEqual({ ok: true, values: ["María", "$45.000", "Tu Empresa"] });
  });

  it("un automático puede llevar un ejemplo propio", () => {
    expect(resolveExamples(["contact_name"], ["Nicolás"])).toEqual({
      ok: true,
      values: ["Nicolás"],
    });
  });

  it("aplica la regla de parámetros de WhatsApp y rechaza llaves", () => {
    expect(resolveExamples(["free_text"], ["línea\nnueva"])).toMatchObject({ ok: false });
    expect(resolveExamples(["free_text"], ["{{2}}"])).toMatchObject({ ok: false });
  });

  it("sobran ejemplos → error", () => {
    expect(resolveExamples(["free_text"], ["a", "b"])).toMatchObject({ ok: false });
  });

  it("ninguna muestra del catálogo es promocional", () => {
    const all = sampleValuesFor(["contact_name", "contact_phone", "org_name", "free_text"]);
    expect(all.join(" ")).not.toMatch(/promo/i);
    expect(promotionalExamples(all)).toEqual([]);
  });
});

describe("promotionalExamples", () => {
  it("marca lo que suena a promoción (sin tildes ni mayúsculas)", () => {
    expect(
      promotionalExamples([
        "una promo especial",
        "$45.000",
        "20% de descuento",
        "¡Aprovechá!",
        "Promoción de verano",
        "https://reservas.altos.com/r/793",
        "2x1 en noches",
      ])
    ).toEqual([0, 2, 3, 4, 6]);
  });

  it("no confunde palabras comunes", () => {
    expect(promotionalExamples(["oficina central", "Profesional", "15/12/2026"])).toEqual([]);
  });
});

describe("previewValuesFor", () => {
  it("lo escrito si hay; si no, la muestra", () => {
    expect(previewValuesFor(["contact_name", "free_text"], ["", "$45.000"])).toEqual([
      "María",
      "$45.000",
    ]);
    expect(previewValuesFor(["free_text"], null)).toEqual(["texto de ejemplo"]);
  });
});

describe("parseExamples (multipart)", () => {
  it("ausente = undefined; JSON válido = lista; basura = invalid", () => {
    expect(parseExamples(null)).toBeUndefined();
    expect(parseExamples("")).toBeUndefined();
    expect(parseExamples('["", "$45.000"]')).toEqual(["", "$45.000"]);
    expect(parseExamples("{nope")).toBe("invalid");
    expect(parseExamples('[1]')).toBe("invalid");
    expect(parseExamples(JSON.stringify(["a", "b", "c", "d", "e", "f"]))).toBe("invalid");
  });
});
