import { z } from "zod";
import { REPLY_DELAY_MAX_MS, REPLY_DELAY_MIN_MS } from "@/lib/agent-timing";
import { TEAM_SILENCE_MAX_MS, TEAM_SILENCE_MIN_MS } from "@/lib/agent-presence";
import { getDb, schema } from "@/lib/db";
import {
  INSTRUCTIONS_EXTENDED_MAX,
  instructionsProblem,
  PROFILE_LIMITS,
} from "@/lib/agent-profile-limits";
import { visibleMax } from "@/lib/text-length";
import { scoped } from "@/lib/db/tenant";
import type { DbOrTx } from "@/server/kb/service";
import { syncTrainerContactName } from "@/server/trainer/conversation";

/**
 * Servicio del perfil del agente (015, D8): compartido por la página Agente
 * (`PUT /api/agent/profile`) y por el entrenador. Un cambio de nombre se
 * refleja en el contacto sintético de la Bandeja.
 */

export type AgentProfile = typeof schema.agentProfile.$inferSelect;

export { PROFILE_LIMITS };

export const profileUpdateSchema = z.object({
  enabled: z.boolean().optional(),
  name: visibleMax(z.string().trim().min(1), PROFILE_LIMITS.name).optional(),
  tone: visibleMax(z.string(), PROFILE_LIMITS.tone).nullable().optional(),
  /**
   * 050: acá va el techo absoluto; el tope de CADA empresa (15.000 o 30.000
   * según `extendedInstructions`) lo aplica `updateProfile`, que conoce lo
   * guardado.
   */
  instructions: visibleMax(z.string(), INSTRUCTIONS_EXTENDED_MAX).nullable().optional(),
  escalationRules: visibleMax(z.string(), PROFILE_LIMITS.escalationRules).nullable().optional(),
  greeting: visibleMax(z.string(), PROFILE_LIMITS.greeting).nullable().optional(),
  /** 022: espera antes de responder (ms); null = default de instancia. */
  replyDelayMs: z
    .number()
    .int()
    .min(REPLY_DELAY_MIN_MS)
    .max(REPLY_DELAY_MAX_MS)
    .nullable()
    .optional(),
  /** 025: el WhatsApp es también el número personal del dueño. */
  sharedPersonalNumber: z.boolean().optional(),
  /** 039: el agente mira los videos del cliente (gasta más tokens). */
  readVideos: z.boolean().optional(),
  /** 049: la conversación se etiqueta sola al recibir un comprobante de pago. */
  tagPaymentReceipts: z.boolean().optional(),
  /** 050: instrucciones de hasta 30.000 caracteres en vez de 15.000. */
  extendedInstructions: z.boolean().optional(),
  /** 055: los contactos se agendan solos; apagado, quedan con su número. */
  autoSaveContactNames: z.boolean().optional(),
  /** 031: cuánto se calla el agente cuando el equipo escribe (ms); null = 10 min. */
  teamSilenceMs: z
    .number()
    .int()
    .min(TEAM_SILENCE_MIN_MS)
    .max(TEAM_SILENCE_MAX_MS)
    .nullable()
    .optional(),
});
export type ProfilePatch = z.infer<typeof profileUpdateSchema>;

export class ProfileError extends Error {
  constructor(
    public readonly code: "not_found" | "invalid",
    message: string
  ) {
    super(message);
    this.name = "ProfileError";
  }
}

export async function getProfile(
  organizationId: string,
  db: DbOrTx = getDb()
): Promise<AgentProfile | null> {
  const rows = await db
    .select()
    .from(schema.agentProfile)
    .where(scoped(schema.agentProfile.organizationId, organizationId))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateProfile(
  organizationId: string,
  patch: ProfilePatch,
  db: DbOrTx = getDb()
): Promise<{ before: AgentProfile; after: AgentProfile }> {
  const before = await getProfile(organizationId, db);
  if (!before) throw new ProfileError("not_found", "Perfil del agente no encontrado");
  // 050: único punto donde se aplica el tope por empresa. Por acá pasan la
  // página Agente, el Entrenador, Claude por MCP y el «Deshacer».
  const problem = instructionsProblem({
    current: { instructions: before.instructions, extended: before.extendedInstructions },
    patch: { instructions: patch.instructions, extended: patch.extendedInstructions },
  });
  if (problem) throw new ProfileError("invalid", problem);
  const updated = await db
    .update(schema.agentProfile)
    .set({ ...patch, updatedAt: new Date() })
    .where(scoped(schema.agentProfile.organizationId, organizationId))
    .returning();
  const after = updated[0];
  if (!after) throw new ProfileError("not_found", "Perfil del agente no encontrado");
  if (patch.name !== undefined && patch.name !== before.name) {
    await syncTrainerContactName(organizationId, after.name, db);
  }
  return { before, after };
}
