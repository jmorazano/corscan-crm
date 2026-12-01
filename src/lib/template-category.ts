/**
 * Categoría de las plantillas según Meta (fix dic-2026). PURO: lo usan el
 * sync, el webhook `template_category_update` y la pantalla de Plantillas.
 *
 * Meta recategoriza sola las plantillas aprobadas (p. ej. UTILITY →
 * MARKETING) y desde entonces las cobra y las limita como marketing: un
 * número que recibe varias por día empieza a rebotar con 131049. Antes el
 * CRM solo leía el estado y seguía mostrando la categoría del alta.
 */

export type TemplateCategory = "UTILITY" | "MARKETING" | "AUTHENTICATION";

const CATEGORIES: readonly TemplateCategory[] = [
  "UTILITY",
  "MARKETING",
  "AUTHENTICATION",
];

export function normalizeCategory(raw: unknown): TemplateCategory | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return (CATEGORIES as readonly string[]).includes(upper)
    ? (upper as TemplateCategory)
    : null;
}

const LABELS: Record<TemplateCategory, string> = {
  UTILITY: "Utilidad",
  MARKETING: "Marketing",
  AUTHENTICATION: "Autenticación",
};

export function categoryLabel(raw: string): string {
  const c = normalizeCategory(raw);
  return c ? LABELS[c] : raw;
}

/**
 * Qué escribir en la fila local a partir de lo que informa Meta. `null` =
 * nada cambió (o Meta no mandó una categoría reconocible: jamás se borra la
 * que hay).
 *
 * `previousCategory` queda con la categoría ANTERIOR solo mientras difiera de
 * la actual: es la marca de «Meta la cambió». Meta la informa en
 * `previous_category`; si no la manda pero la categoría cambió, la anterior es
 * la que teníamos guardada.
 */
export function categoryPatch(
  local: { category: string; previousCategory: string | null },
  remote: { category?: unknown; previous_category?: unknown }
): { category: TemplateCategory; previousCategory: TemplateCategory | null } | null {
  const category = normalizeCategory(remote.category);
  if (!category) return null;

  const localCategory = normalizeCategory(local.category);
  const remotePrevious = normalizeCategory(remote.previous_category);
  let previous: TemplateCategory | null;
  if (remotePrevious) {
    previous = remotePrevious;
  } else if (localCategory && localCategory !== category) {
    previous = localCategory;
  } else {
    previous = normalizeCategory(local.previousCategory);
  }
  if (previous === category) previous = null;

  if (
    localCategory === category &&
    normalizeCategory(local.previousCategory) === previous
  ) {
    return null;
  }
  return { category, previousCategory: previous };
}

/**
 * Aviso para el propietario cuando Meta cambió la categoría. `null` si no la
 * cambió.
 */
export function categoryNotice(
  category: string,
  previousCategory: string | null
): string | null {
  const now = normalizeCategory(category);
  const before = normalizeCategory(previousCategory);
  if (!now || !before || now === before) return null;
  const change = `Meta la pasó de ${LABELS[before]} a ${LABELS[now]}.`;
  if (now === "MARKETING") {
    return (
      `${change} Desde entonces se cobra como marketing y Meta limita cuántos ` +
      "mensajes de marketing recibe cada número: si a la misma persona le " +
      "llegan varios por día, algunos no se entregan. Para avisos " +
      "transaccionales, escribí una plantilla nueva puramente informativa, " +
      "atada a una reserva, pedido o pago puntual y sin nada promocional."
    );
  }
  return change;
}
