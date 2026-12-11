import { z } from "zod";
import { MAX_PARAM_LENGTH, MAX_TEMPLATE_VARIABLES } from "@/lib/template-body";

const examplesSchema = z
  .array(z.string().max(MAX_PARAM_LENGTH))
  .max(MAX_TEMPLATE_VARIABLES);

/**
 * Campo `examples` del multipart de alta/edición de plantillas (fix
 * dic-2026): JSON con un ejemplo por variable. Ausente = `undefined` (el
 * servicio decide si hacía falta); mal formado = "invalid".
 */
export function parseExamples(
  raw: FormDataEntryValue | null
): string[] | undefined | "invalid" {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return "invalid";
  }
  const parsed = examplesSchema.safeParse(json);
  return parsed.success ? parsed.data : "invalid";
}
