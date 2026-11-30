import { describe, expect, it } from "vitest";
import { nameEditFrom, nameEditedLabel, nameLooksLikePhone } from "@/lib/contact-name-edit";

const PHONE = "5493513676981";

describe("nameLooksLikePhone", () => {
  it("el nombre es el número", () => {
    expect(nameLooksLikePhone(PHONE, PHONE)).toBe(true);
    expect(nameLooksLikePhone("+54 9 351 367-6981", PHONE)).toBe(true);
  });

  it("con letras no es un número", () => {
    expect(nameLooksLikePhone("Alfredo", PHONE)).toBe(false);
    expect(nameLooksLikePhone("Alfredo 2", PHONE)).toBe(false);
  });

  it("vacío o pocos dígitos distintos al teléfono no cuentan", () => {
    expect(nameLooksLikePhone("", PHONE)).toBe(false);
    expect(nameLooksLikePhone("123", PHONE)).toBe(false);
  });

  it("Instagram: solo la regla de 6+ dígitos", () => {
    expect(nameLooksLikePhone("17841400000", "ig:17841400000")).toBe(true);
    expect(nameLooksLikePhone("juan.ig", "ig:17841400000")).toBe(false);
  });
});

describe("nameEditedLabel tras agendar", () => {
  it("dice quién y cuándo", () => {
    const edit = nameEditFrom({ nameEditedAt: "2026-11-30T12:00:00.000Z", nameEditedByName: "Juan" });
    expect(edit).not.toBeNull();
    expect(nameEditedLabel(edit!, () => "x")).toBe("Nombre puesto a mano por Juan · x");
  });
});
