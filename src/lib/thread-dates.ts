/**
 * Fechas del hilo de la Bandeja (PURO, sin Intl: el texto es el mismo en el
 * navegador, en Node y en los tests). Todo en la hora LOCAL de quien mira.
 *
 * Antes el separador decía solo «Hoy»/«Ayer» o «29 de noviembre» y cada
 * burbuja solo la hora: al subir por el hilo la fecha quedaba arriba, fuera
 * de la vista. Ahora el separador dice siempre el día completo y se queda
 * pegado arriba mientras se recorre ese día.
 */

const WEEKDAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MONTHS = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Clave del día local (para agrupar el hilo). */
export function dayKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** «lunes 1 de diciembre», con el año si no es el de `now`. */
export function longDate(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const base = `${WEEKDAYS[d.getDay()]} ${d.getDate()} de ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base} de ${d.getFullYear()}`;
}

/** Separador del hilo: «Hoy · lunes 1 de diciembre», «Ayer · …» o el día solo. */
export function dayLabel(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const date = longDate(iso, now);
  if (sameDay(d, now)) return `Hoy · ${date}`;
  if (sameDay(d, yesterday)) return `Ayer · ${date}`;
  return date.charAt(0).toUpperCase() + date.slice(1);
}

/** «HH:MM» de 24 h. */
export function clockTime(iso: string): string {
  const d = new Date(iso);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** Fecha y hora completas para el tooltip de la hora: «lunes 1 de diciembre de 2026, 08:28». */
export function fullTimestamp(iso: string): string {
  const d = new Date(iso);
  const date = `${WEEKDAYS[d.getDay()]} ${d.getDate()} de ${MONTHS[d.getMonth()]} de ${d.getFullYear()}`;
  return `${date}, ${clockTime(iso)}`;
}
