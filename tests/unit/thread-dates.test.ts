import { describe, expect, it } from "vitest";
import { clockTime, dayKey, dayLabel, fullTimestamp, longDate } from "@/lib/thread-dates";

// Fechas armadas en hora LOCAL (las funciones trabajan en la hora de quien mira).
const at = (y: number, m: number, d: number, h = 12, min = 0) =>
  new Date(y, m - 1, d, h, min).toISOString();
const now = new Date(2026, 11, 1, 10, 0); // martes 1 de diciembre de 2026

describe("fechas del hilo", () => {
  it("hoy y ayer llevan también el día completo", () => {
    expect(dayLabel(at(2026, 12, 1, 8, 28), now)).toBe("Hoy · martes 1 de diciembre");
    expect(dayLabel(at(2026, 11, 30, 21, 14), now)).toBe("Ayer · lunes 30 de noviembre");
  });

  it("ayer cruza el mes y el año", () => {
    const jan1 = new Date(2027, 0, 1, 9, 0);
    expect(dayLabel(at(2026, 12, 31, 23, 59), jan1)).toBe("Ayer · jueves 31 de diciembre de 2026");
  });

  it("otros días: con mayúscula y el año solo si no es el actual", () => {
    expect(dayLabel(at(2026, 11, 29), now)).toBe("Domingo 29 de noviembre");
    expect(dayLabel(at(2025, 11, 29), now)).toBe("Sábado 29 de noviembre de 2025");
    expect(longDate(at(2026, 3, 4), now)).toBe("miércoles 4 de marzo");
  });

  it("hora de 24 h y fecha completa para el tooltip", () => {
    expect(clockTime(at(2026, 12, 1, 8, 5))).toBe("08:05");
    expect(clockTime(at(2026, 12, 1, 21, 49))).toBe("21:49");
    expect(fullTimestamp(at(2026, 12, 1, 8, 28))).toBe("martes 1 de diciembre de 2026, 08:28");
  });

  it("la clave agrupa por día local", () => {
    expect(dayKey(at(2026, 12, 1, 0, 1))).toBe(dayKey(at(2026, 12, 1, 23, 59)));
    expect(dayKey(at(2026, 12, 1, 23, 59))).not.toBe(dayKey(at(2026, 12, 2, 0, 0)));
  });
});
