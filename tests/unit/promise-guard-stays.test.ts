import { describe, expect, it } from "vitest";
import {
  detectBookingPromise,
  STAYS_BOOKING_NOTE,
  staysBookingReply,
  stripStaysBookingPromise,
} from "@/lib/promise-guard";

/**
 * Incidente de Bosque Douglas (28-nov-2026): con calendarios de Airbnb (051)
 * la guarda de promesas reemplazaba ENTERO el mensaje que llevaba el alias de
 * la seña por «la reserva se completa en el sitio, no por chat», cuando el
 * complejo reserva solo por chat. Los disparadores reales, copiados de los
 * logs, eran frases del KB del negocio que explican el trámite.
 */

const ALIAS_KB =
  "Perfecto 🙌\n\nPara confirmar y asegurar la reserva, solicitamos una seña de $50.000.\n\n" +
  "Podés realizar la transferencia a:\n🔹 Alias: fuente.poeta.agua\n🔹 A nombre de: Paz Co\n\n" +
  "Hasta que no recibamos la seña no podemos bloquear las fechas. Una vez realizada, " +
  "envianos el comprobante y ahí dejamos la reserva confirmada.";

describe("eximente a futuro · el trámite contado por el negocio", () => {
  const LEGITIMAS = [
    // las dos frases reales del incidente
    "Una vez realizada, envianos el comprobante y ahí dejamos la reserva confirmada.",
    "¡Recibido! A la brevedad lo chequeamos y ya te confirmamos la reserva 😊",
    // variantes del mismo trámite
    "Cuando recibamos la seña te confirmamos la reserva.",
    "Apenas nos llegue el comprobante de la transferencia, queda confirmada.",
    "Ni bien se acredite el pago te la confirmo por acá.",
    "Una vez que recibimos la seña, la reserva queda confirmada.",
    "Lo verificamos y te confirmamos la reserva.",
    "Te confirmamos la reserva a la brevedad.",
    "Si nos mandás el comprobante de la seña, dejamos la reserva confirmada.",
    "Al recibir la seña te confirmamos la estadía.",
  ];
  for (const frase of LEGITIMAS) {
    it(`no dispara: «${frase}»`, () => {
      expect(detectBookingPromise(frase).promises).toBe(false);
    });
  }

  const SIGUEN_SIENDO_PROMESAS = [
    // afirmaciones: no hay pago ni futuro que las condicione
    "Listo, dejamos la reserva confirmada.",
    "Te confirmo la reserva para 6 personas.",
    "Te confirmamos la reserva, después te paso el enlace.",
    "Te confirmo la reserva, en un rato te mando los datos.",
    "Cuando llegues ya está reservada, quedate tranquilo.",
    "Cuando quieras, queda reservada.",
    "Ya chequeé y te confirmo la reserva.",
    // retener: ninguna condición la vuelve inocente
    "Una vez que pagues la seña te la reservo.",
    "Cuando mandes el comprobante te la bloqueo.",
    // la condición está en OTRA oración
    "Cuando pagues avisame. Queda reservada.",
  ];
  for (const frase of SIGUEN_SIENDO_PROMESAS) {
    it(`sigue disparando: «${frase}»`, () => {
      expect(detectBookingPromise(frase).promises).toBe(true);
    });
  }
});

describe("stripStaysBookingPromise · el mensaje del alias sale entero", () => {
  it("el mensaje real del incidente ya no se toca", () => {
    const resultado = stripStaysBookingPromise(ALIAS_KB);
    expect(resultado.replaced).toBe(false);
    expect(resultado.text).toBe(ALIAS_KB);
  });

  it("si una oración promete, recorta SOLO esa y conserva el alias", () => {
    const texto =
      "Perfecto 🙌 La seña es de $50.000.\n\n🔹 Alias: fuente.poeta.agua\n\n" +
      "Listo, te la reservo para el finde. Mandame el comprobante por acá.";
    const resultado = stripStaysBookingPromise(texto);
    expect(resultado.replaced).toBe(true);
    expect(resultado.match).toBe("te la reservo");
    expect(resultado.text).toContain("fuente.poeta.agua");
    expect(resultado.text).toContain("$50.000");
    expect(resultado.text).toContain("Mandame el comprobante por acá.");
    expect(resultado.text).not.toContain("te la reservo");
    expect(resultado.text).not.toContain("se completa en el sitio");
    expect(resultado.text.endsWith(STAYS_BOOKING_NOTE)).toBe(true);
  });

  it("varias promesas en el mismo mensaje: las saca todas", () => {
    const texto =
      "Te paso el alias: fuente.poeta.agua. Ya te la bloqueo. Queda reservada a tu nombre. Avisame cualquier cosa.";
    const resultado = stripStaysBookingPromise(texto);
    expect(resultado.replaced).toBe(true);
    expect(detectBookingPromise(resultado.text).promises).toBe(false);
    expect(resultado.text).toContain("fuente.poeta.agua");
    expect(resultado.text).toContain("Avisame cualquier cosa.");
  });

  it("si no queda nada útil, manda la nota sola (con el enlace si lo hay)", () => {
    const sola = stripStaysBookingPromise("Listo, reservada.");
    expect(sola.replaced).toBe(true);
    expect(sola.text).toBe(staysBookingReply(null));
    const conEnlace = stripStaysBookingPromise("Te la reservo.", {
      link: "https://bosquedouglas.test/reservar",
    });
    expect(conEnlace.text).toContain("https://bosquedouglas.test/reservar");
  });

  it("la nota y la frase sola no disparan la propia guarda", () => {
    expect(detectBookingPromise(STAYS_BOOKING_NOTE).promises).toBe(false);
    expect(detectBookingPromise(staysBookingReply(null)).promises).toBe(false);
    expect(detectBookingPromise(staysBookingReply("https://x.test/r")).promises).toBe(false);
    const dosVueltas = stripStaysBookingPromise(stripStaysBookingPromise("Te la reservo. Gracias por escribir, Mary.").text);
    expect(dosVueltas.replaced).toBe(false);
  });
});

/**
 * Incidentes de Bosque Douglas (28 y 29-nov-2026): ante «¿Cuántos baños
 * tiene?» y «¿Se puede hacer late check out?» el agente no tenía el dato,
 * derivó y escribió «Te lo confirmo…». La regla del clítico tomaba ese «lo»
 * (el DATO) como la reserva y la respuesta salía reemplazada por la frase de
 * la reserva. Disparador copiado de los logs: «Te lo confirmo».
 */
describe("«te lo confirmo» habla de un dato, no de la reserva", () => {
  const LEGITIMAS = [
    "Te lo confirmo con el equipo y te aviso 😊",
    "Ese dato no lo tengo a mano. Te lo confirmo en un rato.",
    "Buena pregunta 🙌 Te lo confirmo apenas me respondan.",
    "Lo consulto con el equipo y te lo confirmo.",
    "Lo consulto con el equipo y te la confirmo.",
    "Pregunto y te la confirmo por acá.",
    "La cantidad de baños te la confirmo con el equipo.",
    "Te lo confirmamos a la brevedad.",
    "te lo confirmo",
  ];
  for (const frase of LEGITIMAS) {
    it(`no dispara: «${frase}»`, () => {
      expect(detectBookingPromise(frase).promises).toBe(false);
      expect(stripStaysBookingPromise(frase).replaced).toBe(false);
    });
  }

  const SIGUEN_SIENDO_PROMESAS = [
    "Te la confirmo, quedate tranquila.",
    "Dale, te la confirmo para el finde.",
    "La reserva te lo confirmo ya mismo.",
    "Ya consulté y te confirmo la reserva.",
    "Te confirmo la reserva para 6 personas.",
  ];
  for (const frase of SIGUEN_SIENDO_PROMESAS) {
    it(`sigue disparando: «${frase}»`, () => {
      expect(detectBookingPromise(frase).promises).toBe(true);
    });
  }

  it("la respuesta derivada sale como la escribió el agente", () => {
    const texto =
      "Ese dato no lo tengo a mano 🙏 Te lo confirmo con el equipo y en breve te escriben.";
    const resultado = stripStaysBookingPromise(texto);
    expect(resultado.replaced).toBe(false);
    expect(resultado.text).toBe(texto);
    expect(resultado.text).not.toContain(STAYS_BOOKING_NOTE);
  });
});
