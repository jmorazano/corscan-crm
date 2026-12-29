import { and, asc, desc, eq, gt } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { scoped } from "@/lib/db/tenant";
import { newId } from "@/lib/db/ids";
import { getEnv } from "@/lib/env";
import { chatJson, type ChatMessage } from "@/lib/ai";
import { getAiConfig } from "@/server/ai/credentials";
import { publish } from "@/server/events/bus";
import { notifyHandoff } from "@/server/push/events";
import { isWindowOpen } from "@/server/inbox/window";
import { SendError, sendText } from "@/server/inbox/send";
import {
  AgentAction,
  degradeAction,
  isCalendarAction,
  isListingsAction,
  isGenericToolAction,
  isSheetsAction,
  isStaysAction,
  isFormatArtifactReason,
  isMcpAction,
  isConcreteAvailabilityQuery,
  resolveStage,
  type AgentActionType,
} from "@/server/ai/actions";
import { stripBookingPromise, stripStaysBookingPromise } from "@/lib/promise-guard";
import { detectAppointmentClaim, TEAM_CONFIRMS_APPOINTMENT } from "@/lib/appointment-guard";
import { businessFixedAmounts, safePriceReply, stripPrices } from "@/lib/price-guard";
import { stripUnknownContactData } from "@/lib/privacy-guard";
import {
  interactiveAgentNote,
  sanitizeInteractive,
  type Interactive,
} from "@/lib/instagram/interactive";
import { canFillContactField, normalizeContactPhone, normalizeEmail } from "@/lib/contact-data";
import { visitNote } from "@/lib/meli/render";
import { normalizeContactName } from "@/lib/contact-name";
import { canOverwriteContactName } from "@/lib/history-import";
import { agentTextFor, isAgentTurnMessage, isCustomerTurnMessage } from "@/lib/inbound-media";
import { outboundAgentText } from "@/lib/outbound-media";
import { matchesHandoffIntent } from "@/server/ai/handoff";
import { isAcknowledgingReaction, isPlainAcknowledgment } from "@/server/ai/acknowledgment";
import { repeatsPreviousReply } from "@/lib/reply-repeat";
import {
  isTeamBroadcastMessage,
  lastConversationEvent,
  lastTeamMessageAt,
  recordContactRenamed,
  recordConversationEvent,
  recordSilence,
} from "@/server/ai/events";
import {
  agentPresence,
  isTeamMessage,
  pendingAfterTeam,
  resolveTeamSilenceMs,
} from "@/lib/agent-presence";
import { withSendRetry } from "@/lib/send-retry";
import { hasPendingAttachment, needsReceiptAck, RECEIPT_ACK_TEXT } from "@/lib/receipt-ack";
import type { MessageDetails } from "@/lib/instagram/types";
import { applyOptOut } from "@/server/inbox/side-effects";
import { advanceLeadStage, loadLeadStageState, type StageTarget } from "@/server/inbox/lead-stage";
import {
  clipReason,
  friendlyProviderError,
  friendlySendError,
  friendlyToolFailure,
  type ConversationEventDetails,
  type SilentReason,
} from "@/lib/conversation-events";
import { announcesLookup } from "@/lib/lookup-promise";
import { buildAgentSystemPrompt, promptContact, renderOriginSection } from "@/server/ai/prompts";
import {
  executeBookAppointment,
  executeCheckAvailability,
  loadCalendarContext,
  renderCalendarSection,
  type CalendarContext,
} from "@/server/calendar/agent-tools";
import {
  executeMcpAction,
  loadMcpContext,
  mcpMenuLines,
  profileHasActions,
  renderMcpSection,
  MCP_TOOL_TEXT_ROLE,
  type McpContext,
} from "@/server/mcp/agent-tools";
import { executeDynamicTool } from "@/server/mcp/dynamic-tools";
import { executeSearchSheet, loadSheetsContext, type SheetsContext } from "@/server/sheets/sources";
import { noAvailabilityReply, type NoAvailabilitySearch } from "@/lib/no-availability";
import { clockSection } from "@/lib/agent-clock";
import {
  executeListingsAction,
  listingForVisit,
  loadListingsContext,
  renderListingsPromptSection,
  type ListingsContext,
} from "@/server/meli/agent-tools";
import {
  executeStaysAction,
  loadStaysContext,
  renderStaysPromptSection,
  type StaysContext,
} from "@/server/ical/agent-tools";
import { inBackground as inBackgroundAttention, openWaitForHandoff } from "@/server/attention/waits";

/** 038: lo que queda en el hilo si el modelo insiste en callar por el formato. */
const FORMAT_ARTIFACT_SILENCE =
  "el modelo de IA devolvió dos veces una respuesta con formato inválido; revisá el mensaje y respondé a mano";

/** Vueltas extra al modelo por resultados de herramienta (research D6). */
const MAX_TOOL_ROUNDS = 2;

/**
 * 016: el presupuesto de herramientas es POR FAMILIA (agenda / conector) con
 * una cota TOTAL encima. Antes había un solo contador compartido: una empresa
 * con agenda Y conector podía quedarse sin vueltas a mitad de una consulta de
 * alojamientos porque las había gastado en la agenda — y peor, degradaba con
 * el texto cableado de turnos ("te confirmo el turno con el equipo") a alguien
 * que estaba preguntando por una cabaña.
 */
const MAX_TOOL_ROUNDS_TOTAL = 4;

/**
 * 032: vueltas de herramientas GENÉRICAS por turno. Un paso de una reserva
 * puede encadenar dos o tres (iniciar → cargar el celular del chat → ver el
 * resumen) antes de contestarle al cliente.
 */
const MAX_GENERIC_TOOL_ROUNDS = 3;

/**
 * Vueltas del CONECTOR (search_stays/show_stay) por turno. Eran 2 (las de la
 * agenda): «8, 10 o 6 personas» o «dividir el grupo en dos casas» necesitan
 * una búsqueda más, y al tercer pedido el cliente recibía «te confirmo en un
 * ratito» + atención humana (14-oct-2026). El reloj del tramo sigue igual.
 */
const MAX_MCP_TOOL_ROUNDS = 3;

/** Agotó las consultas al sistema de reservas: que conteste con lo que sabe. */
const MCP_BUDGET_CORRECTION =
  "Ya no podés hacer más consultas al sistema de reservas en este turno. Respondele AHORA al cliente con lo que ya sabés: si las búsquedas no encontraron lugar, decíselo y ofrecele otras fechas o dividir el grupo. No prometas que vas a seguir buscando ni le digas que le confirmás después.";

/** 032: el modelo pide herramientas sin parar: que conteste con lo que tiene. */
const GENERIC_BUDGET_CORRECTION =
  "Ya no podés usar más herramientas en este turno. Respondele AHORA al cliente con lo que ya sabés (sin prometer que vas a consultar después) o usá handoff.";

/**
 * Reloj duro de TODO el tramo de herramientas del turno. El servidor del
 * cliente no lo operamos nosotros y su latencia no es nuestra: sin esta cota,
 * tres vueltas con timeout de 10 s cada una más el pensar del modelo pueden
 * dejar a una persona esperando en WhatsApp mucho más de lo tolerable.
 */
const TOOL_WALL_CLOCK_MS = 45_000;

/**
 * Turno del agente (FR-021..FR-025).
 *
 * Coalesce + lock in-process por conversación: ráfagas de mensajes → UNA
 * respuesta; nunca dos turnos simultáneos; lo que llega durante un turno
 * re-encola exactamente un turno más. Suficiente para el monolito de una
 * instancia (sin colas externas — Constitución II).
 */

type CoalesceEntry = {
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  pending: boolean;
  /** 022: espera de ESTA empresa (ms), resuelta al agendar. */
  delayMs: number;
};

const globalForAgent = globalThis as unknown as {
  __agentCoalesce?: Map<string, CoalesceEntry>;
};

function coalesceMap(): Map<string, CoalesceEntry> {
  if (!globalForAgent.__agentCoalesce) {
    globalForAgent.__agentCoalesce = new Map();
  }
  return globalForAgent.__agentCoalesce;
}

/**
 * Punto de entrada con debounce (mensajes entrantes reales). 022: la espera
 * la resuelve el llamador POR EMPRESA (`maybeRunAgentTurn`); sin valor rige
 * el default de instancia. La entrada del coalesce recuerda la última
 * espera para re-esperar lo mismo tras un turno.
 */
export function scheduleAgentTurn(conversationId: string, delayMs?: number): void {
  const map = coalesceMap();
  const entry = map.get(conversationId) ?? {
    timer: null,
    running: false,
    pending: false,
    delayMs: getEnv().AGENT_COALESCE_MS,
  };
  if (delayMs !== undefined) entry.delayMs = delayMs;
  map.set(conversationId, entry);

  if (entry.running) {
    entry.pending = true; // se re-encola al terminar el turno actual
    return;
  }
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void executeTurn(conversationId);
  }, entry.delayMs);
}

async function executeTurn(conversationId: string): Promise<void> {
  const map = coalesceMap();
  const entry = map.get(conversationId);
  if (!entry || entry.running) return;
  entry.running = true;
  try {
    await runAgentTurn(conversationId);
  } catch (err) {
    console.error("[agente] turno falló:", err);
    await recordUnexpectedFailure(conversationId);
  } finally {
    entry.running = false;
    if (entry.pending) {
      entry.pending = false;
      // 011: el turno pendiente RE-DEBOUNCEA — llegó gente escribiendo
      // durante el turno anterior; esperar la ventana completa de nuevo da
      // tiempo a que termine la ráfaga y produce UNA respuesta con todo.
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void executeTurn(conversationId);
      }, entry.delayMs);
    } else {
      map.delete(conversationId);
    }
  }
}

/**
 * 036: RETOMA al vencer la ventana del equipo. Cuando el agente calla porque
 * alguien del equipo está atendiendo, queda un timer para el momento en que
 * vence la ventana: ahí corre un turno normal, que decide con los datos de
 * ese momento (si el equipo ya contestó no pasa nada; si lo pendiente es un
 * «gracias» tampoco; si el cliente quedó esperando, responde). Un timer por
 * conversación: reprogramar reemplaza al anterior.
 */
const RESUME_MARGIN_MS = 2_000;

const globalForResume = globalThis as unknown as {
  __agentResume?: Map<string, ReturnType<typeof setTimeout>>;
};

function resumeMap(): Map<string, ReturnType<typeof setTimeout>> {
  if (!globalForResume.__agentResume) globalForResume.__agentResume = new Map();
  return globalForResume.__agentResume;
}

export function scheduleResumeCheck(conversationId: string, at: Date): void {
  const map = resumeMap();
  const previous = map.get(conversationId);
  if (previous) clearTimeout(previous);
  const delay = Math.max(0, at.getTime() - Date.now()) + RESUME_MARGIN_MS;
  const timer = setTimeout(() => {
    map.delete(conversationId);
    // Con un turno en curso o esperando el debounce, ese turno ya mira todo.
    if (coalesceMap().has(conversationId)) return;
    scheduleAgentTurn(conversationId, 0);
  }, delay);
  // No retiene el proceso (tests, apagado ordenado).
  timer.unref?.();
  map.set(conversationId, timer);
}

/** Ventana máxima hacia atrás para reprogramar retomas al arrancar. */
const RESUME_BOOT_LOOKBACK_MS = 24 * 60 * 60_000;
/** Una ventana que venció hace más que esto ya no se retoma tras un reinicio. */
const RESUME_BOOT_STALE_MS = 30 * 60_000;

/**
 * 036 (AC2.5): los timers viven en memoria; un deploy los pierde. Al
 * arrancar se reprograman las conversaciones cuyo ÚLTIMO evento es «el
 * equipo está atendiendo» y cuya ventana vence pronto o venció hace poco.
 */
export async function rescheduleTeamResumes(): Promise<number> {
  try {
    const since = new Date(Date.now() - RESUME_BOOT_LOOKBACK_MS);
    const rows = await getDb()
      .selectDistinctOn([schema.conversationEvent.conversationId], {
        conversationId: schema.conversationEvent.conversationId,
        kind: schema.conversationEvent.kind,
        reason: schema.conversationEvent.reason,
        details: schema.conversationEvent.details,
      })
      .from(schema.conversationEvent)
      .where(gt(schema.conversationEvent.createdAt, since))
      .orderBy(schema.conversationEvent.conversationId, desc(schema.conversationEvent.createdAt));
    let count = 0;
    const now = Date.now();
    for (const row of rows) {
      if (row.kind !== "ai_silent" || row.reason !== "team_active" || !row.details?.until) continue;
      const until = new Date(row.details.until);
      if (Number.isNaN(until.getTime()) || until.getTime() < now - RESUME_BOOT_STALE_MS) continue;
      scheduleResumeCheck(row.conversationId, until);
      count++;
    }
    if (count > 0) console.log(`[boot] ${count} retoma(s) del agente reprogramada(s)`);
    return count;
  } catch (err) {
    console.error("[boot] no se pudieron reprogramar las retomas:", err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * 031: un turno que reventó por algo inesperado deja la línea en el hilo
 * (antes solo quedaba en el log y el cliente se quedaba sin respuesta sin
 * que nadie en el CRM lo supiera).
 */
async function recordUnexpectedFailure(conversationId: string): Promise<void> {
  try {
    const rows = await getDb()
      .select({
        organizationId: schema.conversation.organizationId,
        isTest: schema.conversation.isTest,
      })
      .from(schema.conversation)
      .where(eq(schema.conversation.id, conversationId))
      .limit(1);
    const row = rows[0];
    if (!row || row.isTest) return;
    await recordConversationEvent({
      organizationId: row.organizationId,
      conversationId,
      kind: "ai_error",
      reason: "unexpected",
    });
  } catch {
    // la bitácora jamás tumba nada
  }
}

/**
 * Ejecuta UN turno del agente ahora (el Laboratorio lo llama directo, con
 * debounce 0 y sin pasar por el coalesce).
 */
export async function runAgentTurn(conversationId: string): Promise<void> {
  const db = getDb();
  const convRows = await db
    .select()
    .from(schema.conversation)
    .where(eq(schema.conversation.id, conversationId))
    .limit(1);
  const conversation = convRows[0];
  if (!conversation) return;
  // 015: la conversación del entrenador tiene su propio turno
  // (src/server/ai/trainer.ts); el agente de clientes jamás la atiende.
  if (conversation.kind === "trainer") return;
  const organizationId = conversation.organizationId;

  // Config de IA DE LA EMPRESA dueña de la conversación (US3): sin config,
  // el turno corta acá — antes de cualquier llamada al proveedor.
  const aiConfig = await getAiConfig(organizationId);
  if (!aiConfig) return;

  // 011 (FR-007): a un contacto dado de baja no se le responde nada —
  // defensa en profundidad además del corte en la ingesta.
  const contactRow = conversation.isTest
    ? null
    : await loadContact(organizationId, conversation.contactId);

  const profileRows = await db
    .select()
    .from(schema.agentProfile)
    .where(eq(schema.agentProfile.organizationId, organizationId))
    .limit(1);
  const profile = profileRows[0];
  if (!profile) return;
  // El toggle global aplica a conversaciones reales; el Laboratorio evalúa el
  // comportamiento configurado aunque el agente aún no esté encendido.
  if (!conversation.isTest && !profile.enabled) return;

  // 031: de acá en adelante, cada vez que el agente NO responde queda el
  // motivo en el hilo (solo conversaciones reales: el Laboratorio tiene su
  // propio informe). Sin IA configurada o con el agente apagado no hay
  // líneas: ahí no es «no respondió», es «no hay agente».
  // CRM-5: cuando el turno responde a una reacción, su traza no se funde con
  // la de un silencio anterior igual (cada reacción deja su línea).
  // Se fija al arrancar el turno (antes de cualquier silencio) con el último
  // entrante, y se confirma con `lastInbound`: identifica la reacción de ESTE
  // turno, así otra reacción que llegue en el medio no se funde con ella.
  let turnReaction: { id: string; createdAt: Date } | undefined;
  if (!conversation.isTest) {
    const [latestIn] = await db
      .select({ id: schema.message.id, type: schema.message.type, createdAt: schema.message.createdAt })
      .from(schema.message)
      .where(and(eq(schema.message.conversationId, conversationId), eq(schema.message.direction, "in")))
      .orderBy(desc(schema.message.createdAt))
      .limit(1);
    if (latestIn?.type === "reaction") turnReaction = { id: latestIn.id, createdAt: latestIn.createdAt };
  }
  const silence = async (reason: SilentReason, details?: ConversationEventDetails): Promise<void> => {
    if (conversation.isTest) return;
    await recordSilence({ organizationId, conversationId, reason, details, reaction: turnReaction });
  };

  const history = await db
    .select()
    .from(schema.message)
    .where(eq(schema.message.conversationId, conversationId))
    .orderBy(desc(schema.message.createdAt))
    .limit(20);
  history.reverse();
  // La reacción que atiende este turno es la última pendiente (posterior a lo
  // último que mandó el negocio), aunque después haya llegado un texto durante
  // el debounce: así su línea no se funde con un silencio anterior igual. Se
  // resuelve ANTES de cualquier corte (contacto conocido, baja, equipo…).
  if (!conversation.isTest) {
    const pending = pendingReactionOf(history);
    if (pending) turnReaction = { id: pending.id, createdAt: pending.createdAt };
  }

  // 042 (decisión del dueño): la baja que declaró el AGENTE bloquea lo que
  // inicia la empresa (seguimientos, campañas), pero si el cliente vuelve a
  // escribir se le responde: fue él quien escribió. «BAJA»/«STOP» siguen
  // callando al agente como en 011.
  if (contactRow?.optedOutAt && contactRow.optedOutSource !== "agent") {
    await silence("opted_out");
    return;
  }

  // 025 (US4): el WhatsApp es también el celular personal del dueño. A quien
  // el dueño ya conocía desde el celular (agenda, historial, o le escribió él
  // primero) el agente NO le contesta: son amigos, familia y conocidos, no
  // leads. Corte determinístico ANTES del proveedor, sin handoff ni push: el
  // dueño ve el mensaje en su teléfono como siempre.
  if (shouldSkipKnownContact(profile.sharedPersonalNumber, contactRow)) {
    await silence("known_contact");
    return;
  }

  // CRM-5: una reacción (👍 a un mensaje) cuenta como turno del cliente.
  const lastInbound = [...history].reverse().find(isAgentTurnMessage);
  if (!lastInbound) {
    // CRM-5: la reacción del turno quedó fuera de los últimos 20 mensajes (el
    // negocio escribió mucho después): igual deja su línea.
    if (turnReaction) {
      await silence("no_reply_needed", {
        detail: "la reacción quedó atrás de los últimos mensajes del negocio; no se responde.",
      });
    }
    return;
  }
  if (!turnReaction && lastInbound.type === "reaction") {
    turnReaction = { id: lastInbound.id, createdAt: lastInbound.createdAt };
  }

  // 031 (decisión del dueño): el equipo presente calla al agente N minutos;
  // el switch apagado dura hasta que lo prendan; la atención humana espera a
  // que una persona escriba y, vencida la ventana desde ahí, la IA retoma.
  // Reemplaza el corte viejo «handoff o IA apagada → return».
  const windowMs = resolveTeamSilenceMs(profile.teamSilenceMs);
  // 036: las difusiones del equipo (mismo texto a varios chats) no cuentan.
  const lastTeamAt = conversation.isTest ? null : await lastTeamMessageAt(organizationId, conversationId);
  const presence = agentPresence({
    aiEnabled: conversation.aiEnabled,
    handoffAt: conversation.handoffAt,
    lastTeamAt,
    now: new Date(),
    windowMs,
  });
  const windowMinutes = Math.round(windowMs / 60_000);
  // En modo de prueba (`selected`) un chat con la IA apagada está fuera de la
  // prueba: el agente no habla ahí, tampoco para acusar un comprobante.
  const ackCandidate =
    !conversation.isTest &&
    profile.tagPaymentReceipts &&
    (conversation.aiEnabled
      ? conversation.handoffAt !== null
      : profile.agentScope !== "selected");
  // CRM-6: con una imagen o PDF todavía en lectura no se decide nada (ni el
  // acuse ni la retoma): al terminar, media.ts suelta otro turno.
  if (ackCandidate && hasPendingAttachment(history, new Date())) return;
  // CRM-6: con «Etiquetar comprobantes de pago» encendido, un comprobante en
  // atención humana o con la IA del chat apagada recibe un acuse fijo (sin
  // modelo) y nada más: la marca de atención humana y el switch quedan.
  if (
    ackCandidate &&
    isWindowOpen(conversation.lastInboundAt) &&
    !lastInbound.details?.standby &&
    needsReceiptAck({
      enabled: profile.tagPaymentReceipts,
      history,
      aiEnabled: conversation.aiEnabled,
      handoffAt: conversation.handoffAt,
      // Un envío fallido del equipo no le llegó al cliente: no cuenta.
      lastTeamAt: await lastTeamMessageAt(organizationId, conversationId, { skipFailed: true }),
      now: new Date(),
      agentScope: profile.agentScope,
    })
  ) {
    await deliverReply(conversation, RECEIPT_ACK_TEXT, null, { receiptAck: true });
    return;
  }
  if (presence.silent) {
    // 036: al vencer la ventana del equipo, otro turno decide si el cliente
    // quedó esperando una respuesta.
    if (presence.reason === "team_active" && presence.until) {
      scheduleResumeCheck(conversationId, presence.until);
    }
    await silence(presence.reason, {
      ...(presence.until ? { until: presence.until.toISOString() } : {}),
      minutes: windowMinutes,
      ...(presence.reason === "handoff" && conversation.handoffReason
        ? { handoffReason: conversation.handoffReason }
        : {}),
    });
    return;
  }

  // 017: si lo último de la conversación ya es del negocio (el dueño
  // respondió desde el celular, o alguien mandó algo desde el CRM), el
  // agente no habla encima.
  const lastMessage = history[history.length - 1];
  if (lastMessage && lastMessage.direction === "out") {
    // CRM-5: la reacción no se queda sin traza (p. ej. salió una plantilla
    // automática o respondió el equipo durante el debounce).
    if (turnReaction) {
      await silence("no_reply_needed", {
        detail: "el negocio ya había escrito después de la reacción; no se responde encima.",
      });
    }
    return;
  }
  // 030: otra app (p. ej. ManyChat) maneja este hilo de Instagram: el
  // agente no puede responder (Instagram rechazaría el envío).
  if (lastInbound.details?.standby) {
    await silence("standby");
    return;
  }

  // 014 (FR-011): si lo último que mandó la empresa fue una NOTIFICACIÓN
  // enviada por API (plantilla con api_key_id), un simple acuse de recibo
  // del cliente no merece respuesta — se corta ANTES del proveedor. Si
  // preguntó o pidió algo, el modelo atiende con la sección transaccional.
  const transactional = transactionalContext(history);
  if (transactional?.allAcknowledgments) {
    await silence("acknowledgment");
    return;
  }

  // CRM-5: una reacción al mensaje del EQUIPO es una confirmación, aunque la
  // ventana del equipo ya haya vencido (pendingAfterTeam solo mira dentro de
  // ella): no se llama al modelo y queda la línea de «decidió no responder».
  // La regla mira el mensaje REALMENTE reaccionado (`details.reactionToId`),
  // no el último saliente, y deja afuera las difusiones (036): `lastTeamAt`
  // ya las excluye, así que una difusión posterior a él no cuenta.
  // Los pendientes pueden ser solo acuses escritos («ok»): también confirman.
  // Con una ráfaga se miran TODAS las reacciones pendientes (las posteriores a
  // lo último que mandó el negocio): basta una que apunte a otro mensaje (p. ej.
  // el 👍 a la pregunta de la IA) para que el turno siga y la atienda.
  const confirmsTeam = async (r: {
    text?: string | null;
    details?: { reactionToId?: string } | null;
  }): Promise<boolean> => {
    // Un 👎, un ❓ o similar no confirma nada: llega al modelo.
    if (!isAcknowledgingReaction(r.text)) return false;
    const targetId = r.details?.reactionToId;
    let target = targetId ? history.find((m) => m.id === targetId) : undefined;
    // El mensaje reaccionado puede ser anterior a los últimos 20: se busca
    // por id, con scope de empresa y conversación.
    if (targetId && !target) target = await loadMessageById(organizationId, conversationId, targetId);
    // El mensaje reaccionado se clasifica por sí mismo (humano y no difusión),
    // sin depender de `lastTeamAt`: ese solo mira los últimos 10 del equipo y
    // puede ser null si todos fueron difusiones.
    return Boolean(
      target &&
        isTeamMessage(target) &&
        !(await isTeamBroadcastMessage(organizationId, conversationId, target))
    );
  };
  // Las dos reglas de silencio (esta y la retoma de 036, abajo) usan la misma
  // decisión sobre las reacciones pendientes, sea cual sea el orden de llegada
  // de los acuses escritos y las reacciones.
  let reactionsAllToTeam = true;
  if (!conversation.isTest) {
    const lastOutIdx = history.reduce((acc, m, i) => (m.direction === "out" ? i : acc), -1);
    for (const r of history.slice(lastOutIdx + 1)) {
      if (r.direction !== "in" || r.type !== "reaction") continue;
      if (!(await confirmsTeam(r))) {
        reactionsAllToTeam = false;
        break;
      }
    }
  }
  const pendingAreAcks = pendingCustomerMessages(history).every(
    (m) => m.type === "text" && isPlainAcknowledgment(m.text)
  );
  if (!conversation.isTest && lastInbound.type === "reaction" && pendingAreAcks && reactionsAllToTeam) {
    await silence("no_reply_needed", {
      detail: "el cliente solo agradeció o confirmó lo que le dijo el equipo; no quedó esperando respuesta.",
    });
    return;
  }

  // 036: RETOMA — el cliente escribió mientras el equipo atendía y nadie le
  // contestó. Se responde solo si quedó esperando algo.
  const resuming =
    !conversation.isTest &&
    pendingAfterTeam({ lastTeamAt, windowMs, lastInboundAt: lastInbound.createdAt });
  if (resuming) {
    if (!isWindowOpen(conversation.lastInboundAt)) {
      // El equipo ya estaba ahí: no se deriva por la ventana de 24 h.
      // CRM-5: si lo que se atiende es una reacción, queda la línea.
      if (turnReaction) {
        await silence("no_reply_needed", {
          detail: "la ventana de 24 h se cerró mientras tanto y el equipo ya estaba atendiendo; no se responde a la reacción.",
        });
      }
      return;
    }
    const pending = pendingCustomerMessages(history);
    // (Una reacción sola al mensaje del equipo ya se silenció arriba.) Los
    // acuses escritos solo callan si TODAS las reacciones pendientes también
    // confirman al equipo: un 👍 a otra pregunta sigue requiriendo respuesta.
    if (pending.length > 0 && pendingAreAcks && reactionsAllToTeam) {
      await silence("no_reply_needed", {
        detail: "el cliente solo agradeció o confirmó lo que le dijo el equipo; no quedó esperando respuesta.",
      });
      return;
    }
  }

  // 031: vuelve. Si venía de una atención humana ya atendida por el equipo,
  // se limpia (el panel deja de mostrarla) y queda la línea de la vuelta.
  if (!conversation.isTest) {
    await resumeIfSilenced(conversation, presence.resumed, windowMinutes);
  }

  // Ventana cerrada: el agente JAMÁS envía texto libre → handoff 'ventana'.
  if (!conversation.isTest && !isWindowOpen(conversation.lastInboundAt)) {
    // CRM-5: una reacción no abre ni cierra la ventana: si estaba cerrada (o
    // venció durante el debounce, o la tomó una retoma ya programada), no se
    // deriva por «ventana» por un 👍; queda la línea y nada más.
    if (lastInbound.type === "reaction") {
      await silence("no_reply_needed", {
        detail: "la ventana de 24 h ya estaba cerrada y una reacción no la reabre; no se responde.",
      });
      return;
    }
    await applyHandoff(conversationId, organizationId, "ventana");
    return;
  }

  // 031: el equipo intervino en lo que el agente tiene delante — sus mensajes
  // entran como «assistant», así que el prompt aclara que no los escribió él.
  const teamIntervened = history.some((m) => isTeamMessage(m));

  // Patrón de respaldo ANTES del LLM (FR-022).
  if (lastInbound.text && matchesHandoffIntent(lastInbound.text)) {
    await applyHandoff(conversationId, organizationId, "cliente");
    return;
  }

  // Constitución III: las dos lecturas pasan por scoped() como el resto del
  // repo (venían con eq() pelado desde 001; mismo resultado, una regla menos
  // que recordar a mano).
  const kb = await db
    .select()
    .from(schema.kbEntry)
    .where(scoped(schema.kbEntry.organizationId, organizationId))
    .orderBy(asc(schema.kbEntry.createdAt));
  // 044: las etapas con su tipo y orden, y dónde está el lead hoy.
  const stageState = await loadLeadStageState(organizationId, conversation.contactId);
  const stages = stageState.stages;

  // Agenda (005): la sección solo existe si la empresa conectó calendario.
  // Un fallo al cargarla NO tumba el turno: el agente opera sin agenda.
  // 016: el último enlace seguro del conector, para que la frase de reemplazo
  // de la guarda de promesas pueda ofrecer dónde reservar de verdad.
  let lastStayLink: string | null = null;
  let calendar: CalendarContext | null = null;
  try {
    calendar = await loadCalendarContext(organizationId, conversation.contactId);
  } catch (err) {
    console.error("[agente] no se pudo cargar la agenda:", err instanceof Error ? err.message : err);
  }

  // Conector MCP (016): la sección solo existe si la empresa tiene conector
  // habilitado con un perfil que declara acciones. Igual que la agenda, un
  // fallo al cargarlo NO tumba el turno — el agente opera sin datos en vivo.
  // En sandbox jamás sale a la red (FR-013).
  let mcp: McpContext | null = null;
  try {
    mcp = await loadMcpContext(organizationId, conversationId, {
      sandbox: conversation.isTest,
    });
  } catch (err) {
    console.error(
      "[agente] no se pudo cargar el conector MCP:",
      err instanceof Error ? err.message : err
    );
  }
  const mcpSection = mcp
    ? renderMcpSection(mcp, {
        hasCalendar: calendar !== null,
        contactPhone: contactRow?.phone ?? null,
      })
    : null;

  // 032: lo que escribió el cliente DESPUÉS de la última respuesta del
  // agente (o del equipo). Es lo único que vale como conformidad para una
  // herramienta que escribe en el sistema del negocio.
  const customerConsent = customerSinceLastReply(history);
  // Los importes que la guarda de precios deja salir: los montos fijos que el
  // negocio escribió (cochera, ropa blanca, transfer) y, se suman más abajo,
  // los que devolvió una herramienta genérica EN ESTE TURNO (032, el resumen
  // de la reserva) y los de las planillas (034).
  const turnAmounts: number[] = businessFixedAmounts([
    profile.instructions,
    profile.escalationRules,
    profile.greeting,
    ...kb.flatMap((entry) => [entry.answer, entry.content]),
  ]);
  let wroteThisTurn = false;

  // Publicaciones de Mercado Libre (025): snapshot LOCAL — el turno nunca sale
  // a la red por esto, así que el Laboratorio queda aislado por construcción.
  // Un fallo al cargarlas no tumba el turno: el agente atiende sin ellas.
  let listings: ListingsContext | null = null;
  try {
    listings = await loadListingsContext(organizationId, { sandbox: conversation.isTest });
  } catch (err) {
    console.error(
      "[agente] no se pudieron cargar las publicaciones:",
      err instanceof Error ? err.message : err
    );
  }
  const calendarBookable =
    calendar !== null &&
    calendar.integration.status !== "reconnect_required" &&
    calendar.integration.rules.agentBookingEnabled;
  const listingsSection = listings
    ? renderListingsPromptSection(listings, { calendarBookable })
    : null;

  // 051: calendarios de las unidades (iCal de Airbnb): también un snapshot
  // LOCAL — el turno jamás sale a la red por esto. Un fallo no tumba el
  // turno: el agente atiende sin ellos.
  let stays: StaysContext | null = null;
  try {
    stays = await loadStaysContext(organizationId);
  } catch (err) {
    console.error(
      "[agente] no se pudieron cargar los calendarios:",
      err instanceof Error ? err.message : err
    );
  }
  const staysSection = stays ? renderStaysPromptSection(stays) : null;

  // Planillas de consulta (034): la COPIA local; las vencidas se refrescan
  // con un timeout corto (nunca en sandbox). Un fallo no tumba el turno: el
  // agente atiende sin planillas. Sus importes pueden salir (guarda de 021).
  let sheets: SheetsContext | null = null;
  try {
    sheets = await loadSheetsContext(organizationId, { sandbox: conversation.isTest });
  } catch (err) {
    console.error(
      "[agente] no se pudieron cargar las planillas:",
      err instanceof Error ? err.message : err
    );
  }
  if (sheets) turnAmounts.push(...sheets.amounts);
  const sheetsSearchable = Boolean(sheets?.section && sheets.searchable);

  /**
   * Entrega conversacional con la GUARDA DE PROMESAS (016, FR-009).
   *
   * El sistema del cliente es de SOLO LECTURA: la allowlist de herramientas
   * hace imposible que el agente EJECUTE una reserva, pero nada le impedía
   * PROMETERLA por WhatsApp ("listo, te la reservo para el finde"). Eso es
   * peor que un error técnico: la persona se queda tranquila, no reserva en
   * el sitio, y la cabaña se la lleva otro.
   *
   * La guarda se aplica SOLO con conector activo. Con agenda (005) y sin
   * conector, "te reservo el turno" es exactamente lo que el agente debe
   * decir — ahí sí puede agendar de verdad.
   */
  /**
   * 025 (AC3.3): guarda de privacidad del texto saliente, para TODA empresa.
   * El corpus es todo lo que el modelo tuvo delante en este turno (system,
   * historial, resultados de herramientas) más el teléfono del contacto: un
   * teléfono o email que no salga de ahí, no sale del agente.
   */
  const guardPrivacy = (text: string): string => {
    const guarded = stripUnknownContactData(text, {
      corpus: messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"),
      extraPhones: contactRow ? [contactRow.phone] : [],
    });
    if (guarded.replaced) {
      console.warn(
        `[agente] dato de contacto ajeno suprimido en ${conversation.id} (${guarded.removed.length})`
      );
    }
    return guarded.text;
  };

  /**
   * 030: extras de Instagram (botones, tarjetas, respuestas rápidas). Solo en
   * Instagram y solo con enlaces que estén en el contexto del turno.
   */
  const extrasFor = (raw: { quick_replies?: unknown; buttons?: unknown; cards?: unknown } | null | undefined): Interactive | null => {
    if (conversation.kind !== "instagram" || !raw) return null;
    const { interactive, dropped } = sanitizeInteractive(raw, {
      corpus: messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"),
    });
    if (dropped > 0) {
      console.warn(`[agente] ${dropped} extra(s) de Instagram descartado(s) en ${conversation.id}`);
    }
    return interactive;
  };

  // CRM-5: solo si lo último que escribió el cliente fue la reacción: ahí el
  // vencimiento de la ventana no deriva a «ventana» (una reacción no la abre).
  const windowReaction = () => (lastInbound.type === "reaction" ? turnReaction : undefined);

  // Agenda conectada con el agendado APAGADO (o pidiendo reconexión): el
  // servidor rechaza book_appointment, pero el modelo igual podía escribir
  // «te agendé el martes a las 10». Ese texto no sale: va la frase del equipo
  // y se deriva, como cuando pide la herramienta. Una sola vez por turno.
  let appointmentHandedOff = false;
  const guardAppointmentClaim = async (text: string): Promise<boolean> => {
    if (!calendar || calendarBookable || appointmentHandedOff) return false;
    const claim = detectAppointmentClaim(text, { hasOwnAppointment: calendar.nextOwn !== null });
    if (!claim.claims) return false;
    appointmentHandedOff = true;
    console.warn(
      `[agente] turno afirmado con el agendado apagado en ${conversation.id}: ${claim.match ?? "?"}`
    );
    await deliverConversationalReply(
      conversation,
      TEAM_CONFIRMS_APPOINTMENT,
      lastInbound.id,
      null,
      null,
      null,
      windowReaction(),
      turnReaction
    );
    await applyHandoff(
      conversationId,
      organizationId,
      "modelo",
      "quiso confirmar un turno, pero el agente no tiene permiso para agendar"
    );
    return true;
  };

  const say = async (
    raw: string,
    extrasRaw?: {
      quick_replies?: unknown;
      buttons?: unknown;
      cards?: unknown;
      awaiting_reply?: boolean;
      opt_out?: boolean;
    } | null
  ): Promise<void> => {
    const text = guardPrivacy(raw);
    if (await guardAppointmentClaim(text)) return;
    const interactive = extrasFor(extrasRaw);
    // 042: la marca viaja con el mensaje (sin marca = sin seguimiento).
    const details = extrasRaw?.awaiting_reply === undefined ? null : { awaitingReply: extrasRaw.awaiting_reply };
    const afterDelivery = async (delivered: boolean): Promise<void> => {
      if (delivered && extrasRaw?.opt_out === true) await agentOptOut();
    };
    // 051: con calendarios la guarda de promesas también corre: la
    // ocupación es un espejo con demora y la reserva la confirma el sistema
    // del complejo, nunca el agente.
    if (!mcp && !stays) {
      await afterDelivery(
        await deliverConversationalReply(conversation, text, lastInbound.id, null, interactive, details, windowReaction(), turnReaction)
      );
      return;
    }
    // 032: con reservas habilitadas el agente PUEDE ofrecer y hacer la
    // reserva; solo se vigila que no AFIRME que quedó hecha. Y si ya salió
    // bien una escritura en la conversación, afirmarlo es la verdad.
    const canWrite = mcp?.dynamic?.canWrite ?? false;
    const wrote = wroteThisTurn || (mcp?.dynamic?.wroteInConversation ?? false);
    // Sin conector y con calendarios (051) el complejo reserva por chat: se
    // recorta solo la oración que promete y el resto (alias de la seña,
    // resumen) sale igual.
    const guarded =
      canWrite && wrote
        ? { text, replaced: false, match: null }
        : !mcp
          ? stripStaysBookingPromise(text, { link: lastStayLink })
          : stripBookingPromise(text, { link: lastStayLink, claimsOnly: canWrite });
    if (guarded.replaced) {
      console.warn(
        `[agente] promesa de reserva suprimida en ${conversation.id}: ${guarded.match ?? "?"}`
      );
    }
    // 021: la guarda de precios corre DESPUÉS de la de promesas. Si aquella
    // reemplazó el mensaje, su frase segura no tiene importes y esta no
    // hace nada; al revés, una frase de precio recortada podría dejar una
    // promesa intacta.
    let finalText = guarded.text;
    let fallback: string | null = null;
    // 028: la decisión puede ser de la EMPRESA (un hotel informa precios y
    // otro no), no solo del proveedor: el contexto ya la resolvió.
    if (mcp?.hidePrices) {
      const priced = stripPrices(finalText, { link: lastStayLink, allowedAmounts: turnAmounts });
      if (priced.replaced) {
        console.warn(
          `[agente] importe suprimido en ${conversation.id}: ${priced.match ?? "?"}`
        );
        // Sacarle los precios a una respuesta puede dejarla IGUAL a la
        // anterior (el modelo repitió la lista para contestar «¿cuánto
        // sale?»), y entonces la guarda anti-duplicado de 011 la silencia.
        // Silencio ante una pregunta directa es lo peor de los dos mundos:
        // si pasa, se manda la frase de los valores, que sí es información
        // nueva para quien preguntó.
        fallback = safePriceReply(lastStayLink);
      }
      finalText = priced.text;
    }
    await afterDelivery(
      await deliverConversationalReply(
        conversation,
        finalText,
        lastInbound.id,
        fallback,
        interactive,
        details,
        windowReaction(),
        turnReaction
      )
    );
  };

  // 055: con el agendado automático apagado el nombre lo pone solo el equipo,
  // aunque el modelo mande `contact_name` igual.
  const learnName = async (proposed: string | undefined): Promise<void> => {
    if (!profile.autoSaveContactNames) return;
    await learnContactName(organizationId, conversation.contactId, proposed);
  };

  // 042: el agente declaró la baja («no me interesa, no me escribas»). Solo
  // con el seguimiento encendido (es la única sección del prompt que la
  // ofrece) y nunca en el Laboratorio.
  const agentOptOut = async (): Promise<void> => {
    if (conversation.isTest || !profile.followUpEnabled) return;
    const fresh = await applyOptOut({
      organizationId,
      contactId: conversation.contactId,
      at: new Date(),
      source: "agent",
    });
    if (!fresh) return;
    await recordConversationEvent({ organizationId, conversationId, kind: "ai_opt_out", reason: "agent" });
    publish(organizationId, {
      type: "conversation.updated",
      data: { conversation: { id: conversationId } },
    });
  };

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: buildAgentSystemPrompt({
        profile,
        kb,
        stages,
        currentStageId: stageState.current?.id ?? null,
        calendarSection: calendar ? renderCalendarSection(calendar) : null,
        calendarBookingEnabled: calendar?.integration.rules.agentBookingEnabled ?? false,
        transactionalNotice: transactional?.notice ?? null,
        mcpSection,
        mcpActionMenu: mcp ? mcpMenuLines(mcp) : null,
        mcpOverridesKb: mcpSection !== null,
        channel: conversation.kind === "instagram" ? "instagram" : "whatsapp",
        listingsSection,
        staysSection,
        sheetsSection: sheets?.section ?? null,
        sheetsSearchable,
        receiptsToSheet: sheets?.receiptsEnabled ?? false,
        sharedPersonalNumber: profile.sharedPersonalNumber,
        // 042: pide la marca «espera respuesta» (y ofrece la baja).
        followUp: profile.followUpEnabled,
        // La hora del negocio AHORA (después de la espera): las reglas de
        // horario del dueño dependen de ella. La zona es la de la empresa.
        clock: clockSection(new Date(), profile.followUpTimezone),
        // 030: Instagram · 035: también el anuncio Click-to-WhatsApp. El
        // canal de la conversación decide el encabezado (el Entrenador no
        // llega acá: tiene su propio turno).
        originSection: renderOriginSection(
          conversation.igOrigin ?? null,
          conversation.kind === "instagram" ? "instagram" : "whatsapp"
        ),
        // El nombre del perfil (o el que le guardó el negocio): sin esto el
        // agente no podía saludar por el nombre aunque se lo pidieran.
        contact: promptContact(contactRow, conversation.kind),
        teamIntervened,
        teamResume: resuming
          ? { minutesWaiting: Math.max(1, Math.round((Date.now() - lastInbound.createdAt.getTime()) / 60_000)) }
          : null,
      }),
    },
    // 020: un entrante sin texto (una foto, un audio que no se pudo
    // transcribir) ya no desaparece del historial: `agentTextFor` le da una
    // línea con qué mandó el cliente. Sin esto el agente contestaba el
    // mensaje anterior o, peor, quedaba mudo.
    ...history
      .map((m) => ({
        role: m.direction === "in" ? ("user" as const) : ("assistant" as const),
        content:
          m.direction === "in"
            ? agentTextFor({
                type: m.type,
                mediaState: m.mediaState,
                text: m.text,
                mediaSummary: m.mediaSummary,
                details: m.details,
              })
            : // 026: un adjunto que mandó el equipo (o el celular) no
              // desaparece del contexto aunque no tenga epígrafe.
              // 030: y lo que se mostró con botones o tarjetas tampoco.
              [
                outboundAgentText({
                  type: m.type,
                  text: m.text,
                  status: m.status,
                  contacts: m.details?.contacts,
                }),
                interactiveAgentNote(m.details),
              ]
                .filter(Boolean)
                .join(" ") || null,
      }))
      .filter((m): m is { role: "user" | "assistant"; content: string } => !!m.content),
  ];

  const result = await chatJson(aiConfig, AgentAction, messages);
  if (!result.ok) {
    if (result.error === "not_configured") return;
    // Fallo persistente del proveedor o salida imposible → escalar (FR-022).
    console.error(`[agente] fallo del proveedor (raw): ${result.detail}`);
    await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(result));
    return;
  }

  let action: AgentActionType = result.data;

  // 038: callar «porque la respuesta anterior no fue JSON» no es callar: el
  // modelo le contestó al aviso de formato. Se vuelve a pedir UNA vez, de
  // cero; si insiste, la línea del hilo lo dice en criollo.
  if (action.action === "none" && isFormatArtifactReason(action.reason)) {
    console.warn(`[agente] «none» por el formato en ${conversationId} (${clipReason(action.reason)}): se vuelve a pedir`);
    const again = await chatJson(aiConfig, AgentAction, messages);
    if (again.ok) action = again.data;
    if (action.action === "none" && isFormatArtifactReason(action.reason)) {
      action = { action: "none", reason: FORMAT_ARTIFACT_SILENCE };
    }
  }

  // 031: la nota del lead puede viajar con una herramienta (`lead_note`) o
  // quedar de un `update_lead` que la guarda de promesas no dejó salir. Se
  // guarda UNA vez por texto: el modelo suele repetirla en la vuelta siguiente.
  const savedNotes = new Set<string>();
  const saveLeadNote = async (note: string | undefined): Promise<void> => {
    const text = note?.trim();
    if (!text || savedNotes.has(text)) return;
    savedNotes.add(text);
    await appendLeadNote(organizationId, conversation.contactId, text);
  };
  const toolsAvailable =
    mcpSection !== null || calendar !== null || listingsSection !== null || staysSection !== null || sheetsSearchable;

  // 044: la etapa que el modelo mandó con su acción, o la que corresponde
  // por una regla fija. Pasa por las reglas de `canAutoMove` (solo avanza);
  // un nombre que no existe se ignora. El Laboratorio nunca mueve leads.
  const applyStage = async (target: string | StageTarget | undefined): Promise<void> => {
    if (conversation.isTest || !target) return;
    let resolved: StageTarget;
    if (typeof target === "string") {
      const st = resolveStage(target, stages);
      if (!st) return;
      resolved = { stageId: st.id };
    } else {
      resolved = target;
    }
    const moved = await advanceLeadStage(organizationId, conversation.contactId, resolved, stageState);
    if (moved) {
      publish(organizationId, {
        type: "conversation.updated",
        data: { conversation: { id: conversationId } },
      });
    }
  };

  // Loop de herramienta de la agenda (D6): el servidor ejecuta, el modelo
  // vuelve a decidir con el resultado; acotado a MAX_TOOL_ROUNDS.
  let lastAvailabilityText: string | null = null;
  // 016: lo último SEGURO que se supo del conector — plantilla propia,
  // números y enlaces validados, sin un carácter de texto libre del tercero.
  let lastStaySummary: string | null = null;
  let calendarRounds = 0;
  let mcpRounds = 0;
  // Búsquedas del conector que volvieron VACÍAS: «no hay lugar» es una
  // respuesta, y es lo que se le dice al cliente si el modelo se cuelga.
  const emptySearches: NoAvailabilitySearch[] = [];
  let mcpBudgetWarned = false;
  // 032: herramientas genéricas del conector.
  let genericRounds = 0;
  let writesThisTurn = 0;
  let genericBudgetWarned = false;
  // 025: lo último SEGURO que se supo de las publicaciones (plantilla propia +
  // datos normalizados + enlaces de ML validados), por si el modelo se cuelga.
  let lastListingsSummary: string | null = null;
  let listingsRounds = 0;
  // 051: consultas a los calendarios de las unidades.
  let staysRounds = 0;
  let lastStaysSummary: string | null = null;
  // 034: búsquedas en planillas.
  let sheetsRounds = 0;
  const toolDeadline = Date.now() + TOOL_WALL_CLOCK_MS;
  let promiseRetried = false;

  for (;;) {
    for (let round = 0; round < MAX_TOOL_ROUNDS_TOTAL; round++) {
      const wantsCalendar = isCalendarAction(action);
      const wantsMcp = isMcpAction(action);
      const wantsListings = isListingsAction(action);
      const wantsGeneric = isGenericToolAction(action);
      const wantsSheets = isSheetsAction(action);
      const wantsStays = isStaysAction(action);
      if (!wantsCalendar && !wantsMcp && !wantsListings && !wantsGeneric && !wantsSheets && !wantsStays) break;
      // Presupuesto POR FAMILIA: que la agenda se haya agotado no le quita
      // vueltas al conector, ni al revés.
      if (wantsCalendar && calendarRounds >= MAX_TOOL_ROUNDS) break;
      if (wantsMcp && mcpRounds >= MAX_MCP_TOOL_ROUNDS) break;
      if (wantsListings && listingsRounds >= MAX_TOOL_ROUNDS) break;
      if (wantsGeneric && genericRounds >= MAX_GENERIC_TOOL_ROUNDS) break;
      if (wantsSheets && sheetsRounds >= MAX_TOOL_ROUNDS) break;
      if (wantsStays && staysRounds >= MAX_TOOL_ROUNDS) break;
      if (Date.now() >= toolDeadline) break;

      // 031: la nota del lead que vino con la herramienta.
      await saveLeadNote((action as { lead_note?: string }).lead_note);
      // 044: la etapa que vino con la herramienta, y consultar disponibilidad
      // con fechas concretas ya es interés.
      await applyStage((action as { stage?: string }).stage);
      if (isConcreteAvailabilityQuery(action)) await applyStage({ role: "interested" });

      // ---- Planillas de consulta (034) ----------------------------------
      if (isSheetsAction(action)) {
        sheetsRounds++;
        const out = sheets
          ? executeSearchSheet(sheets, { sheet: action.sheet, query: action.query })
          : {
              toolText:
                "[PLANILLA] No hay planillas disponibles en este momento. No inventes datos: respondé con lo que sabés o usá handoff.",
              amounts: [],
            };
        turnAmounts.push(...out.amounts);
        // Como el conector: el resultado es un DATO, entra como usuario.
        messages.push({ role: "user", content: out.toolText });
        const next = await chatJson(aiConfig, AgentAction, messages);
        if (!next.ok) {
          console.error(`[agente] fallo del proveedor tras la planilla (raw): ${next.detail}`);
          await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(next));
          return;
        }
        action = next.data;
        continue;
      }

      // ---- Calendarios de las unidades (051) -----------------------------
      if (isStaysAction(action)) {
        staysRounds++;
        if (!stays) {
          // Pidió calendarios que esta empresa no tiene: degradar sin inventar.
          await say("Dejame confirmar la disponibilidad y te escribo en un ratito.");
          await applyHandoff(conversationId, organizationId, "modelo");
          return;
        }
        const out = executeStaysAction(stays, action);
        if (out.clientSummary) lastStaysSummary = out.clientSummary;
        if (out.link) lastStayLink = out.link;
        // Como el conector: el resultado es un DATO, entra como usuario.
        messages.push({ role: "user", content: out.toolText });
        const next = await chatJson(aiConfig, AgentAction, messages);
        if (!next.ok) {
          console.error(`[agente] fallo del proveedor tras los calendarios (raw): ${next.detail}`);
          if (lastStaysSummary) {
            await say(lastStaysSummary);
            return;
          }
          await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(next));
          return;
        }
        action = next.data;
        continue;
      }

      // ---- Publicaciones de Mercado Libre (025) --------------------------
      if (isListingsAction(action)) {
        listingsRounds++;
        if (!listings) {
          // El modelo pidió publicaciones que esta empresa no tiene: degradar
          // sin inventar.
          await say("Dejame confirmar qué propiedades tenemos disponibles y te escribo en un ratito.");
          await applyHandoff(conversationId, organizationId, "modelo");
          return;
        }
        const out = executeListingsAction(listings, action);
        if (out.clientSummary) lastListingsSummary = out.clientSummary;
        // Como el conector MCP: el resultado es un DATO, entra como usuario.
        messages.push({ role: "user", content: out.toolText });
        const next = await chatJson(aiConfig, AgentAction, messages);
        if (!next.ok) {
          console.error(`[agente] fallo del proveedor tras publicaciones (raw): ${next.detail}`);
          if (lastListingsSummary) {
            await say(lastListingsSummary);
            return;
          }
          await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(next));
          return;
        }
        action = next.data;
        continue;
      }

      // ---- Herramientas genéricas del conector (032) ---------------------
      if (isGenericToolAction(action)) {
        genericRounds++;
        let toolText: string;
        if (!mcp?.dynamic) {
          toolText =
            "[HERRAMIENTA] No hay herramientas del sistema disponibles en este momento. No inventes resultados: respondé con lo que sabés o usá handoff.";
        } else {
          const out = await executeDynamicTool(
            mcp.integration,
            mcp.dynamic,
            { tool: action.tool, args: action.args },
            {
              conversationId,
              sandbox: conversation.isTest,
              budgetMs: Math.max(0, toolDeadline - Date.now()),
              customerSinceLastReply: customerConsent,
              writesThisTurn,
            }
          );
          toolText = out.toolText;
          turnAmounts.push(...out.amounts);
          if (out.failure && !conversation.isTest) {
            await recordConversationEvent({
              organizationId,
              conversationId,
              kind: "ai_error",
              reason: "tool",
              details: { detail: friendlyToolFailure(out.failure) },
            });
          }
          if (out.wrote) {
            writesThisTurn++;
            wroteThisTurn = true;
            if (!conversation.isTest) {
              const what = `${mcp.integration.label}: ${out.wrote.title ?? out.wrote.tool}`;
              await recordConversationEvent({
                organizationId,
                conversationId,
                kind: "ai_tool_write",
                reason: out.wrote.tool,
                details: { detail: what.slice(0, 160) },
              });
              await appendLeadNote(
                organizationId,
                conversation.contactId,
                `El agente registró en ${what.slice(0, 160)}.`
              );
              // 044: quedó registrado en el sistema del negocio → cliente.
              await applyStage({ role: "won" });
            }
          }
        }
        // Como el resto del conector: el resultado es un DATO de afuera.
        messages.push(
          { role: "assistant", content: JSON.stringify(action) },
          { role: MCP_TOOL_TEXT_ROLE, content: toolText }
        );
        const next = await chatJson(aiConfig, AgentAction, messages);
        if (!next.ok) {
          console.error(`[agente] fallo del proveedor tras herramienta genérica (raw): ${next.detail}`);
          await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(next));
          return;
        }
        action = next.data;
        continue;
      }

      // ---- Conector MCP (016) -------------------------------------------
      if (isMcpAction(action)) {
        mcpRounds++;
        // 032: un conector sin perfil (solo herramientas genéricas) no sabe
        // ejecutar `search_stays`/`show_stay`: el modelo recibe el porqué y
        // vuelve a decidir, en vez de un texto vacío.
        if (mcp && !profileHasActions(mcp)) {
          messages.push({
            role: MCP_TOOL_TEXT_ROLE,
            content: `[HERRAMIENTA] "${action.action}" no está disponible en este negocio. Usá las herramientas de la sección «HERRAMIENTAS DEL SISTEMA DE…» con use_tool.`,
          });
          const retry = await chatJson(aiConfig, AgentAction, messages);
          if (!retry.ok) {
            await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(retry));
            return;
          }
          action = retry.data;
          continue;
        }
        // El modelo pidió una herramienta que esta empresa no tiene: degradar
        // sin inventar y sin escalar a ciegas.
        if (!mcp) {
          await say("Dejame confirmar esa información con el equipo y te escribo en un ratito.");
          await applyHandoff(conversationId, organizationId, "modelo");
          return;
        }
        const out = await executeMcpAction(mcp, action, {
          conversationId,
          sandbox: conversation.isTest,
          budgetMs: Math.max(0, toolDeadline - Date.now()),
        });
        // 031: la consulta no llegó al sistema de reservas — queda en el hilo
        // aunque el agente conteste igual con lo que sepa.
        if (out.failure && !conversation.isTest) {
          await recordConversationEvent({
            organizationId,
            conversationId,
            kind: "ai_error",
            reason: "tool",
            details: { detail: friendlyToolFailure(out.failure) },
          });
        }
        if (out.clientSummary) {
          lastStaySummary = out.clientSummary;
          // El enlace ya pasó por safeLink contra los dominios del perfil
          // cuando el perfil compuso el resumen: extraerlo de ahí es seguro y
          // evita que el pipeline conozca la forma de la respuesta del PMS.
          lastStayLink = out.clientSummary.match(/https:\/\/\S+/)?.[0] ?? lastStayLink;
        }
        if (out.noAvailability) emptySearches.push(out.noAvailability);
        // Corrección #7: el resultado entra como turno de USUARIO, no de
        // sistema — es un DATO que llegó de afuera, no una regla nuestra.
        messages.push({ role: MCP_TOOL_TEXT_ROLE, content: out.toolText });
        const next = await chatJson(aiConfig, AgentAction, messages);
        if (!next.ok) {
          console.error(`[agente] fallo del proveedor tras conector (raw): ${next.detail}`);
          const known = lastStaySummary ?? noAvailabilityReply(emptySearches);
          if (known) {
            await say(known);
            return;
          }
          await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(next));
          return;
        }
        action = next.data;
        continue;
      }

      // ---- Agenda (005) --------------------------------------------------
      // El guard en línea estrecha `action` a la unión de la agenda (con la
      // variable booleana de arriba TypeScript no puede hacerlo).
      if (!isCalendarAction(action)) break;
      calendarRounds++;

      // Sin agenda (o agendado deshabilitado para reservas): el modelo no
      // debió elegir esto — degradar a derivación amable.
      if (!calendar || calendar.integration.status === "reconnect_required") {
        await deliverReply(conversation, "Te confirmo el turno con el equipo en un momento.", null, null, windowReaction());
        await applyHandoff(conversationId, organizationId, "modelo");
        return;
      }
      if (action.action === "book_appointment" && !calendar.integration.rules.agentBookingEnabled) {
        await deliverReply(
          conversation,
          "Perfecto, un compañero del equipo te confirma ese turno enseguida.",
          null,
          null,
          windowReaction()
        );
        await applyHandoff(conversationId, organizationId, "modelo");
        return;
      }

      let toolText: string;
      if (action.action === "check_availability") {
        const out = await executeCheckAvailability(calendar, action.date, conversation.isTest);
        toolText = out.text;
        lastAvailabilityText = out.slots.length > 0 ? out.slots.map((s) => s.label).join(", ") : null;
      } else {
        const contact = await loadContact(organizationId, conversation.contactId);
        if (!contact) return;
        const out = await executeBookAppointment(calendar, {
          organizationId,
          contactId: contact.id,
          contactName: contact.name,
          contactPhone: contact.phone,
          conversationId,
          start: action.start,
          note: action.note,
          sandbox: conversation.isTest,
        });
        if (out.kind === "booked") {
          const reply = action.reply?.trim()
            ? guardPrivacy(action.reply)
            : `¡Listo! Tu turno quedó confirmado para el ${out.appointment.whenText}.`;
          await deliverReply(conversation, reply, null, null, windowReaction());
          if (!conversation.isTest) {
            await appendLeadNote(
              organizationId,
              conversation.contactId,
              `Turno agendado: ${out.appointment.whenText}${action.note ? ` — ${action.note}` : ""}`
            );
            publish(organizationId, {
              type: "conversation.updated",
              data: { conversation: { id: conversationId } },
            });
          }
          return;
        }
        if (out.kind === "escalate") {
          await deliverReply(conversation, out.text, null, null, windowReaction());
          await applyHandoff(conversationId, organizationId, "error", "no se pudo reservar el turno en el calendario");
          return;
        }
        toolText = out.text;
      }

      messages.push({ role: "system", content: toolText });
      const next = await chatJson(aiConfig, AgentAction, messages);
      if (!next.ok) {
        console.error(`[agente] fallo del proveedor tras herramienta (raw): ${next.detail}`);
        await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(next));
        return;
      }
      action = next.data;
    }

    // 031 (US2): guarda de PROMESAS VACÍAS. «Busco opciones para 10 personas…»
    // sin haber buscado deja al cliente esperando para siempre: el agente solo
    // vuelve a hablar cuando el cliente escribe. Con herramientas disponibles y
    // sin ninguna consulta en el turno, ese texto no sale: se guarda la nota (si
    // la había) y se le pide UNA vez que consulte ahora o conteste sin prometer.
    // 032: agotó las vueltas de herramientas genéricas y sigue pidiendo:
    // UNA corrección para que conteste con lo que tiene.
    if (isGenericToolAction(action) && !genericBudgetWarned) {
      genericBudgetWarned = true;
      messages.push(
        { role: "assistant", content: JSON.stringify(action) },
        { role: "system", content: GENERIC_BUDGET_CORRECTION }
      );
      const retry = await chatJson(aiConfig, AgentAction, messages);
      if (!retry.ok) {
        await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(retry));
        return;
      }
      action = retry.data;
      genericRounds = MAX_GENERIC_TOOL_ROUNDS;
      continue;
    }

    // Lo mismo con el conector: antes de degradar, UNA corrección para que le
    // conteste al cliente con lo que ya sabe (casi siempre: «no hay lugar»).
    if (isMcpAction(action) && !mcpBudgetWarned && Date.now() < toolDeadline) {
      mcpBudgetWarned = true;
      console.warn(`[agente] consultas del conector agotadas en ${conversation.id}: se le pide que conteste`);
      messages.push(
        { role: "assistant", content: JSON.stringify(action) },
        { role: "system", content: MCP_BUDGET_CORRECTION }
      );
      const retry = await chatJson(aiConfig, AgentAction, messages);
      if (!retry.ok) {
        console.error(`[agente] fallo del proveedor tras agotar el conector (raw): ${retry.detail}`);
        const known = lastStaySummary ?? noAvailabilityReply(emptySearches);
        if (known) {
          await say(known);
          return;
        }
        await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(retry));
        return;
      }
      action = retry.data;
      continue;
    }

    const usedTools = calendarRounds + mcpRounds + listingsRounds + genericRounds + sheetsRounds + staysRounds > 0;
    if (!promiseRetried && toolsAvailable && !usedTools && announcesLookup(conversationalText(action))) {
      promiseRetried = true;
      console.warn(`[agente] promesa de consulta sin consultar en ${conversation.id}: se le pide que consulte`);
      if (action.action === "update_lead") await saveLeadNote(action.note);
      messages.push(
        { role: "assistant", content: JSON.stringify(action) },
        { role: "system", content: PROMISE_CORRECTION }
      );
      const retry = await chatJson(aiConfig, AgentAction, messages);
      if (!retry.ok) {
        console.error(`[agente] fallo del proveedor tras la corrección (raw): ${retry.detail}`);
        await applyHandoff(conversationId, organizationId, "error", friendlyProviderError(retry));
        return;
      }
      action = retry.data;
      continue;
    }
    break;
  }

  // 044: la etapa que vino con la acción final (reply, update_lead, handoff…).
  await applyStage((action as { stage?: string }).stage);

  // 031 (AC2.3): insistió en prometer sin consultar. Sale (callarlo sería
  // peor) y pasa a atención humana con aviso, para que una persona consulte.
  if (
    promiseRetried &&
    calendarRounds + mcpRounds + listingsRounds + genericRounds + sheetsRounds + staysRounds === 0 &&
    announcesLookup(conversationalText(action))
  ) {
    if (action.action === "update_lead") await saveLeadNote(action.note);
    if (action.action === "reply" || action.action === "update_lead") {
      await learnName(action.contact_name);
    }
    await say(conversationalText(action), action.action === "reply" || action.action === "update_lead" ? action : null);
    if (!appointmentHandedOff) {
      await applyHandoff(conversationId, organizationId, "modelo", "avisó que iba a consultar y no lo hizo");
    }
    return;
  }

  // 016: agotado el presupuesto del CONECTOR, el modelo sigue pidiendo datos.
  // Degradar con lo último seguro que se supo — que ya es una respuesta útil
  // de verdad (propiedades, precios y enlace) — y solo escalar si no hay nada.
  // Va por deliverConversationalReply y no por deliverReply: esto NO es la
  // confirmación de una acción ya ejecutada, es una respuesta de conversación.
  if (isMcpAction(action)) {
    if (lastStaySummary) {
      await say(lastStaySummary);
      return;
    }
    // 14-oct-2026: las búsquedas YA dijeron que no hay lugar. Prometer «te
    // confirmo en un ratito» y derivar dejaba al cliente esperando una
    // respuesta que el sistema ya tenía.
    const none = noAvailabilityReply(emptySearches);
    if (none) {
      await say(none);
      return;
    }
    await say("Estoy consultando la disponibilidad y te confirmo en un ratito.");
    await applyHandoff(conversationId, organizationId, "modelo");
    return;
  }

  // 032: insistió con herramientas genéricas después de la corrección.
  if (isGenericToolAction(action)) {
    await say("Dejame confirmarlo con el equipo y te escribo enseguida.");
    await applyHandoff(conversationId, organizationId, "modelo", "pidió más herramientas de las que podía usar en un turno");
    return;
  }

  // 034: siguió buscando en planillas después de agotar las vueltas.
  if (isSheetsAction(action)) {
    await say("Dejame confirmarlo con el equipo y te escribo enseguida.");
    await applyHandoff(conversationId, organizationId, "modelo", "pidió más búsquedas en planillas de las que podía hacer en un turno");
    return;
  }

  // 051: agotadas las consultas a los calendarios, lo último seguro.
  if (isStaysAction(action)) {
    if (lastStaysSummary) {
      await say(lastStaysSummary);
      return;
    }
    await say("Estoy revisando la disponibilidad y te confirmo en un ratito.");
    await applyHandoff(conversationId, organizationId, "modelo");
    return;
  }

  // 025: agotado el presupuesto de publicaciones, lo último seguro que se supo.
  if (isListingsAction(action)) {
    if (lastListingsSummary) {
      await say(lastListingsSummary);
      return;
    }
    await say("Estoy revisando las propiedades disponibles y te paso opciones en un ratito.");
    await applyHandoff(conversationId, organizationId, "modelo");
    return;
  }

  // 025: pedido de visita — TERMINAL. Se anota qué propiedad y cuándo, el
  // lead pasa a la etapa de visita si la empresa tiene una, se le confirma al
  // cliente que una persona le cierra el horario, y se escala con push. El
  // agente jamás confirma una visita por su cuenta (sin agenda no puede).
  if (action.action === "request_visit") {
    await learnName(action.contact_name);
    const listing = listingForVisit(listings, action.listing);
    const reply = action.reply?.trim()
      ? action.reply
      : "¡Perfecto! Ya lo anoté y te confirmo el horario de la visita en un rato.";
    await say(reply);
    if (!conversation.isTest) {
      await appendLeadNote(
        organizationId,
        conversation.contactId,
        visitNote(listing, action.when ?? null, action.listing ?? null)
      );
      const stage = visitStageFor(stages);
      if (stage) await applyStage({ stageId: stage.id });
      publish(organizationId, {
        type: "conversation.updated",
        data: { conversation: { id: conversationId } },
      });
    }
    if (!appointmentHandedOff) await applyHandoff(conversationId, organizationId, "visita");
    return;
  }

  // Agotadas las vueltas y el modelo sigue pidiendo herramienta: degradar
  // a una respuesta útil con lo último que se supo, sin colgarse.
  if (action.action === "check_availability" || action.action === "book_appointment") {
    if (lastAvailabilityText) {
      await deliverReply(
        conversation,
        `Tengo estos horarios disponibles: ${lastAvailabilityText}. ¿Cuál te queda mejor?`,
        null,
        null,
        windowReaction()
      );
      return;
    }
    await deliverReply(conversation, "Te confirmo el turno con el equipo en un momento.", null, null, windowReaction());
    await applyHandoff(conversationId, organizationId, "modelo");
    return;
  }

  if (action.action === "move_stage") {
    const stage = resolveStage(action.stage, stages);
    if (!stage) {
      action = degradeAction(action);
    } else {
      // 044: ya se aplicó arriba con las reglas (solo avanza); acá queda la
      // respuesta que lo acompaña.
      if (action.reply) {
        await say(action.reply, action);
      } else if (turnReaction) {
        await silence("no_reply_needed", { detail: "movió la etapa del lead y no hacía falta contestar." });
      }
      return;
    }
  }

  // 021: el nombre que el huésped dijo en el chat. Va junto a la respuesta,
  // así que se aplica ANTES de contestar: si el modelo ya lo usa en el texto
  // («¡Gracias, Santiago!»), la bandeja no queda contando otra historia.
  if (action.action === "reply" || action.action === "update_lead") {
    await learnName(action.contact_name);
    // 030: el email y el teléfono que dio en el chat.
    await learnContactData(organizationId, conversation.contactId, {
      email: action.contact_email,
      phone: conversation.kind === "instagram" ? action.contact_phone : undefined,
    });
  }

  switch (action.action) {
    case "none":
      // 031: el agente leyó y eligió callar — que se vea, con su motivo.
      await silence("no_reply_needed", { detail: clipReason(action.reason) });
      return;
    case "reply":
      await say(action.text, action);
      return;
    case "update_lead": {
      await saveLeadNote(action.note);
      if (action.reply) {
        await say(action.reply, action);
      } else if (turnReaction) {
        await silence("no_reply_needed", { detail: "anotó el dato del lead y no hacía falta contestar." });
      }
      return;
    }
    case "handoff": {
      if (action.farewell) {
        await say(action.farewell);
      }
      if (!appointmentHandedOff) {
        await applyHandoff(conversationId, organizationId, "modelo", clipReason(action.reason));
      }
      return;
    }
  }
}

type Conversation = typeof schema.conversation.$inferSelect;

/** 031: lo que el agente le diría al cliente con esta acción (para la guarda de promesas). */
function conversationalText(action: AgentActionType): string {
  if (action.action === "reply") return action.text;
  if (action.action === "update_lead") return action.reply ?? "";
  return "";
}

const PROMISE_CORRECTION =
  "Tu respuesta anuncia que vas a buscar, consultar o confirmar algo después. En este sistema NO hay después: " +
  "no vas a volver a hablar hasta que el cliente escriba de nuevo. Si necesitás datos para responder, pedí AHORA " +
  "la herramienta que corresponde (podés sumar \"lead_note\" para guardar la nota del lead). Si no hace falta " +
  "consultar nada, respondé con lo que sabés, sin prometer una búsqueda.";

/**
 * 031: la vuelta del agente. Limpia la atención humana que el equipo ya
 * atendió (y cuya ventana venció) y deja la línea «La IA retomó…». Si venía
 * callado porque el equipo estaba escribiendo, también queda la vuelta, para
 * que el hilo cierre el tramo que abrió el silencio. El switch apagado nunca
 * llega acá: ese lo prende una persona.
 */
async function resumeIfSilenced(
  conversation: Conversation,
  resumed: "handoff" | null,
  minutes: number
): Promise<void> {
  const { organizationId, id: conversationId } = conversation;
  if (resumed) {
    await getDb()
      .update(schema.conversation)
      .set({
        handoffAt: null,
        handoffReason: null,
        updatedAt: new Date(),
      })
      .where(scoped(schema.conversation.organizationId, organizationId, eq(schema.conversation.id, conversationId)));
    publish(organizationId, {
      type: "conversation.updated",
      data: { conversation: { id: conversationId } },
    });
    await recordConversationEvent({
      organizationId,
      conversationId,
      kind: "ai_resumed",
      reason: resumed,
      details: { minutes },
    });
    return;
  }
  const last = await lastConversationEvent(organizationId, conversationId).catch(() => null);
  if (last?.kind === "ai_silent" && last.reason === "team_active") {
    await recordConversationEvent({
      organizationId,
      conversationId,
      kind: "ai_resumed",
      reason: "team_active",
      details: { minutes },
    });
  }
}

/**
 * CRM-5, PURA: la última reacción del cliente posterior a lo último que mandó
 * el negocio (la que atiende el turno, aunque después llegue un texto).
 */
export function pendingReactionOf<T extends { direction: string; type: string }>(
  history: readonly T[]
): T | undefined {
  const lastOut = history.reduce((acc, m, i) => (m.direction === "out" ? i : acc), -1);
  return history
    .slice(lastOut + 1)
    .reverse()
    .find((m) => m.direction === "in" && m.type === "reaction");
}

/**
 * 036, PURA: lo que escribió el cliente DESPUÉS del último mensaje del negocio
 * (agente o equipo), en orden.
 */
export function pendingCustomerMessages<T extends { direction: string; type: string }>(history: readonly T[]): T[] {
  const lastOut = history.reduce((acc, m, i) => (m.direction === "out" ? i : acc), -1);
  return history.slice(lastOut + 1).filter(isCustomerTurnMessage);
}

/**
 * 025 (US4), PURA: ¿el agente se calla con este contacto? Solo si la empresa
 * declaró que el WhatsApp es también el número personal del dueño Y el
 * contacto es conocido del celular. Sin contacto (Laboratorio) nunca.
 */
export function shouldSkipKnownContact(
  sharedPersonalNumber: boolean,
  contact: { knownFromPhoneAt: Date | null } | null
): boolean {
  return Boolean(sharedPersonalNumber && contact?.knownFromPhoneAt);
}

/**
 * 025, PURA: etapa a la que va un lead que pidió visita. Primero una etapa
 * ABIERTA que hable de visitas; si no, la de interesados. Sin ninguna, el
 * lead queda donde está (no se inventan etapas).
 */
export function visitStageFor<T extends { id: string; name: string }>(stages: readonly T[]): T | null {
  const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  return (
    stages.find((st) => /visita/.test(fold(st.name))) ??
    stages.find((st) => /interesad/.test(fold(st.name))) ??
    null
  );
}

export type TransactionalContext = {
  /** Texto de la notificación (para el prompt). */
  notice: string;
  /** true si TODOS los entrantes desde esa notificación son acuses. */
  allAcknowledgments: boolean;
};

/**
 * Contexto transaccional PURO (014, research D5): mira el último saliente
 * anterior a la ráfaga de entrantes. Si es una plantilla enviada por API,
 * la conversación está en modo "notificación": devuelve el texto para el
 * prompt y si los entrantes son solo acuses de recibo. Cualquier otro
 * saliente (agente, operador, campaña) → null: comportamiento intacto.
 */
export function transactionalContext(
  history: readonly {
    direction: "in" | "out";
    type: string;
    text: string | null;
    apiKeyId: string | null;
    /** CRM-5: para saber a qué mensaje apunta una reacción. */
    id?: string;
    details?: { reactionToId?: string } | null;
  }[]
): TransactionalContext | null {
  let lastOut = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.direction === "out") {
      lastOut = i;
      break;
    }
  }
  if (lastOut === -1) return null;
  const outbound = history[lastOut]!;
  if (outbound.type !== "template" || !outbound.apiKeyId) return null;
  const inbounds = history.slice(lastOut + 1).filter((m) => m.direction === "in");
  if (inbounds.length === 0) return null;
  return {
    notice: (outbound.text ?? "").slice(0, 300),
    // CRM-5: una reacción solo es el acuse de la NOTIFICACIÓN si apunta a ella;
    // un 👍 a otro mensaje (o a uno desconocido) no se silencia por esta regla.
    allAcknowledgments: inbounds.every(
      (m) =>
        (m.type === "reaction"
          ? isAcknowledgingReaction(m.text) &&
            outbound.id !== undefined &&
            m.details?.reactionToId === outbound.id
          : isPlainAcknowledgment(m.text))
    ),
  };
}

/**
 * 032 + CRM-5: lo que el cliente escribió después de la última respuesta del
 * negocio y vale como conformidad para una escritura en su sistema. Una
 * reacción solo vale si confirma ESA última respuesta (la que mostró el
 * resumen): un 👍 a un saludo anterior o a un mensaje desconocido no autoriza nada.
 */
export function customerSinceLastReply(
  history: readonly { id: string; direction: string; type: string; text: string | null; details?: { reactionToId?: string } | null }[]
): string[] {
  const lastOutboundIndex = history.reduce((acc, m, i) => (m.direction === "out" ? i : acc), -1);
  const lastOutboundId = lastOutboundIndex >= 0 ? history[lastOutboundIndex]!.id : null;
  return history
    .slice(lastOutboundIndex + 1)
    .filter((m) => m.direction === "in")
    .filter((m) => m.type !== "reaction" || (lastOutboundId !== null && m.details?.reactionToId === lastOutboundId))
    // Una reacción negativa, de duda o ambigua al resumen REVOCA la aprobación
    // (el 👎 no tiene texto para la barrera: se la traduce a una negación).
    .map((m) => (m.type === "reaction" && !isAcknowledgingReaction(m.text) ? "no (reacción negativa)" : (m.text ?? "")))
    .filter((t) => t.trim().length > 0);
}

/** CRM-5: un mensaje de la conversación por id (empresa + conversación). */
async function loadMessageById(
  organizationId: string,
  conversationId: string,
  messageId: string
): Promise<typeof schema.message.$inferSelect | undefined> {
  const rows = await getDb()
    .select()
    .from(schema.message)
    .where(
      scoped(
        schema.message.organizationId,
        organizationId,
        eq(schema.message.conversationId, conversationId),
        eq(schema.message.id, messageId)
      )
    );
  return rows[0];
}

async function loadContact(
  organizationId: string,
  contactId: string
): Promise<{
  id: string;
  name: string;
  phone: string;
  optedOutAt: Date | null;
  /** 042: `agent` = la puso el agente; no lo deja mudo si el cliente vuelve. */
  optedOutSource: "keyword" | "agent" | null;
  /** 021: los tres campos que deciden si el agente puede renombrar. */
  consentSource: string | null;
  nameEditedAt: Date | null;
  isTest: boolean;
  /** 025: el dueño ya lo conocía desde el celular (agenda/historial/eco). */
  knownFromPhoneAt: Date | null;
} | null> {
  const db = getDb();
  const rows = await db
    .select({
      id: schema.contact.id,
      name: schema.contact.name,
      phone: schema.contact.phone,
      optedOutAt: schema.contact.optedOutAt,
      optedOutSource: schema.contact.optedOutSource,
      knownFromPhoneAt: schema.contact.knownFromPhoneAt,
      consentSource: schema.contact.consentSource,
      nameEditedAt: schema.contact.nameEditedAt,
      isTest: schema.contact.isTest,
    })
    .from(schema.contact)
    .where(scoped(schema.contact.organizationId, organizationId, eq(schema.contact.id, contactId)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Guarda el nombre que el huésped dijo en la conversación (021, FR-007..009).
 *
 * Dos filtros, los dos capaces de descartar en silencio:
 * 1. `normalizeContactName`: lo propuesto tiene que PARECER un nombre.
 * 2. `canOverwriteContactName`: lo que cargó una persona del equipo manda —
 *    un import, un alta manual o un nombre editado a mano no se pisan nunca.
 */
async function learnContactName(
  organizationId: string,
  contactId: string,
  proposed: string | undefined
): Promise<void> {
  if (!proposed) return;
  const name = normalizeContactName(proposed);
  if (!name) return;

  const contact = await loadContact(organizationId, contactId);
  if (!contact || contact.isTest) return;
  if (contact.name === name) return;
  if (!canOverwriteContactName(contact)) return;

  await getDb()
    .update(schema.contact)
    .set({ name, updatedAt: new Date() })
    .where(scoped(schema.contact.organizationId, organizationId, eq(schema.contact.id, contactId)));
  // Que en el hilo quede que el nombre lo puso la IA (y cuál tenía antes).
  await recordContactRenamed({ organizationId, contactId, from: contact.name, to: name, by: "agent" });
  publish(organizationId, {
    type: "conversations.updated",
    data: { conversationIds: [] },
  });
}

/**
 * 030 (US7): email y teléfono que la persona dio en el chat. Validados y
 * SOLO si el campo está vacío: lo que cargó una persona del equipo manda.
 */
async function learnContactData(
  organizationId: string,
  contactId: string,
  proposed: { email?: string; phone?: string }
): Promise<void> {
  const email = normalizeEmail(proposed.email);
  const phone = normalizeContactPhone(proposed.phone);
  if (!email && !phone) return;
  const rows = await getDb()
    .select({
      email: schema.contact.email,
      contactPhone: schema.contact.contactPhone,
      isTest: schema.contact.isTest,
    })
    .from(schema.contact)
    .where(scoped(schema.contact.organizationId, organizationId, eq(schema.contact.id, contactId)))
    .limit(1);
  const current = rows[0];
  if (!current || current.isTest) return;
  const patch: Partial<typeof schema.contact.$inferInsert> = {};
  if (email && canFillContactField(current.email)) patch.email = email;
  if (phone && canFillContactField(current.contactPhone)) patch.contactPhone = phone;
  if (Object.keys(patch).length === 0) return;
  await getDb()
    .update(schema.contact)
    .set({ ...patch, updatedAt: new Date() })
    .where(scoped(schema.contact.organizationId, organizationId, eq(schema.contact.id, contactId)));
  publish(organizationId, { type: "conversations.updated", data: { conversationIds: [] } });
}

export type ReplyDecision = "send" | "stale" | "duplicate";

/**
 * Decisión PURA de entrega conversacional (011, unit-testeable):
 * - "stale": llegó un inbound nuevo mientras el modelo pensaba — la
 *   respuesta se descarta y el turno se regenera con el contexto completo.
 * - "duplicate": el texto repite el último saliente (idéntico o casi: el
 *   mismo mensaje con un «¡Hasta luego!» agregado) — jamás repetir.
 */
export function conversationalReplyDecision(input: {
  turnInboundId: string;
  latestInboundId: string | null;
  lastOutboundText: string | null;
  text: string;
}): ReplyDecision {
  if (input.latestInboundId && input.latestInboundId !== input.turnInboundId) {
    return "stale";
  }
  if (repeatsPreviousReply(input.lastOutboundText, input.text)) {
    return "duplicate";
  }
  return "send";
}

/**
 * Entrega conversacional con guardas (011). SOLO para respuestas de
 * conversación (reply/farewell/notas): las confirmaciones de acciones ya
 * ejecutadas (turno reservado) usan deliverReply directo — la acción
 * ocurrió y el cliente debe enterarse igual (FR-004).
 */
export async function deliverConversationalReply(
  conversation: Conversation,
  text: string,
  turnInboundId: string,
  /**
   * 021: qué mandar si `text` resultó ser un duplicado. Lo usa la guarda de
   * precios, que puede dejar una respuesta idéntica a la anterior después de
   * quitarle los importes.
   */
  fallbackOnDuplicate: string | null = null,
  /** 030: extras de Instagram (botones, tarjetas, respuestas rápidas). */
  interactive: Interactive | null = null,
  /** 042: marca «espera respuesta» del agente. */
  details: SendDetails = null,
  /** CRM-5: la reacción que atiende el turno (si el último entrante es una). */
  reaction?: { id: string; createdAt: Date },
  /** CRM-5: la reacción pendiente que el turno atiende (aunque haya texto después): su traza. */
  traceReaction?: { id: string; createdAt: Date }
): Promise<boolean> {
  if (!conversation.isTest) {
    const db = getDb();
    const recent = await db
      .select({
        id: schema.message.id,
        direction: schema.message.direction,
        type: schema.message.type,
        text: schema.message.text,
        createdAt: schema.message.createdAt,
      })
      .from(schema.message)
      .where(eq(schema.message.conversationId, conversation.id))
      .orderBy(desc(schema.message.createdAt))
      .limit(6);
    const decision = conversationalReplyDecision({
      turnInboundId,
      // CRM-5: mismo criterio que `lastInbound` (si no, el turno de una
      // reacción siempre parecería viejo y se reprogramaría para siempre).
      latestInboundId: recent.find(isAgentTurnMessage)?.id ?? null,
      lastOutboundText: recent.find((m) => m.direction === "out")?.text ?? null,
      text,
    });
    if (decision === "stale") {
      // Regenerar con todo lo nuevo; el debounce vuelve a esperar la ráfaga.
      scheduleAgentTurn(conversation.id);
      return false;
    }
    if (decision === "duplicate") {
      const lastOut = recent.find((m) => m.direction === "out")?.text ?? null;
      if (fallbackOnDuplicate && !repeatsPreviousReply(lastOut, fallbackOnDuplicate)) {
        console.warn(
          `[agente] respuesta idéntica en ${conversation.id}: se manda la alternativa`
        );
        return deliverReply(conversation, fallbackOnDuplicate, null, details, reaction);
      }
      console.warn(
        `[agente] respuesta idéntica suprimida en ${conversation.id}`
      );
      await recordSilence({
        organizationId: conversation.organizationId,
        conversationId: conversation.id,
        reason: "duplicate",
        // CRM-5: si el turno respondía a una reacción, deja su propia línea.
        reaction: traceReaction ?? recent.find((m) => m.id === turnInboundId && m.type === "reaction"),
      });
      return false;
    }
  }
  return deliverReply(conversation, text, interactive, details, reaction);
}

/** 042: lo que el agente le agrega al mensaje para el seguimiento. */
type SendDetails = Pick<MessageDetails, "awaitingReply" | "followUp" | "receiptAck"> | null;

/** Entrega la respuesta: envío real o persistencia sandbox (is_test). */
async function deliverReply(
  conversation: Conversation,
  text: string,
  interactive: Interactive | null = null,
  details: SendDetails = null,
  /**
   * CRM-5: el turno responde a esta reacción. Una reacción no reabre la
   * ventana de 24 h: si venció durante la generación o los reintentos, no hay
   * handoff «ventana», solo la línea de que no se responde.
   */
  reaction?: { id: string; createdAt: Date }
): Promise<boolean> {
  if (conversation.isTest) {
    await persistTestOutbound(conversation, text);
    return true;
  }
  try {
    // 036: un 5xx, un corte de red o un timeout de Meta se reintentan antes
    // de rendirse (antes el cliente se quedaba sin respuesta).
    await withSendRetry(
      () =>
        sendText({
          conversationId: conversation.id,
          organizationId: conversation.organizationId,
          text,
          aiGenerated: true,
          interactive,
          details,
        }),
      {
        codeOf: (err) => (err instanceof SendError ? err.code : null),
        onRetry: (attempt, code) =>
          console.warn(`[agente] reintento ${attempt} del envío en ${conversation.id}: ${code}`),
      }
    );
  } catch (err) {
    if (err instanceof SendError && err.code === "window_closed") {
      if (reaction) {
        await recordSilence({
          organizationId: conversation.organizationId,
          conversationId: conversation.id,
          reason: "no_reply_needed",
          details: {
            detail: "la ventana de 24 h se cerró mientras se preparaba la respuesta y una reacción no la reabre; no se responde.",
          },
          reaction,
        });
        return false;
      }
      await applyHandoff(conversation.id, conversation.organizationId, "ventana");
      return false;
    }
    if (err instanceof SendError) {
      // 031: la respuesta no salió (Meta caído, token vencido…). Antes solo
      // quedaba en el log; ahora queda en el hilo con lo que iba a decir,
      // para que el equipo lo pueda mandar a mano.
      console.error(`[agente] la respuesta no salió en ${conversation.id}: ${err.code}`);
      await recordConversationEvent({
        organizationId: conversation.organizationId,
        conversationId: conversation.id,
        kind: "ai_error",
        reason: "send",
        details: { detail: friendlySendError(err.code, err.message), text: text.slice(0, 1500) },
      });
      return false;
    }
    throw err;
  }
  return true;
}

/** Mensaje saliente del sandbox: se persiste, JAMÁS toca la API (FR-031). */
async function persistTestOutbound(
  conversation: Conversation,
  text: string
): Promise<void> {
  const db = getDb();
  await db.insert(schema.message).values({
    id: newId("message"),
    organizationId: conversation.organizationId,
    conversationId: conversation.id,
    direction: "out",
    type: "text",
    text,
    status: "sent",
    aiGenerated: true,
  });
  await db
    .update(schema.conversation)
    .set({ lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(schema.conversation.id, conversation.id));
}

export async function applyHandoff(
  conversationId: string,
  organizationId: string,
  reason: "cliente" | "modelo" | "error" | "ventana" | "visita",
  /** 031: el porqué en criollo (error del proveedor, motivo del modelo). */
  detail?: string
): Promise<void> {
  const db = getDb();
  const updated = await db
    .update(schema.conversation)
    .set({ handoffAt: new Date(), handoffReason: reason, updatedAt: new Date() })
    .where(
      scoped(
        schema.conversation.organizationId,
        organizationId,
        eq(schema.conversation.id, conversationId)
      )
    )
    .returning();
  if (!updated[0]) return;
  publish(organizationId, {
    type: "conversation.updated",
    data: {
      conversation: { id: conversationId, handoffReason: reason },
    },
  });
  // 031: la derivación y su porqué quedan en el hilo.
  if (!updated[0].isTest) {
    await recordConversationEvent({
      organizationId,
      conversationId,
      kind: "ai_handoff",
      reason,
      details: detail ? { detail } : null,
    });
  }
  // 048: desde ahora el cliente espera a una persona.
  const derived = updated[0];
  inBackgroundAttention("apertura en la derivación", () =>
    openWaitForHandoff({
      organizationId,
      conversationId,
      at: derived.handoffAt ?? new Date(),
      reason,
      isTest: derived.isTest,
    })
  );
  // 013 (FR-006): avisar a todos los dispositivos que alguien necesita atención.
  notifyHandoff({ organizationId, conversationId, reason });
}

/**
 * Escrituras del turno del agente SIEMPRE con scope de tenant (Constitución
 * III): el contactId viene de la fila de conversation (misma org), pero si
 * cualquier confusión aguas arriba entregara un id ajeno, el WHERE org+id
 * garantiza que la escritura jamás aterrice en datos de otra organización.
 * Exportadas para el unit test de scoping.
 */
export async function moveLeadToStage(
  organizationId: string,
  contactId: string,
  stageId: string
): Promise<void> {
  const db = getDb();
  await db
    .update(schema.lead)
    .set({ stageId, updatedAt: new Date(), lastActivityAt: new Date() })
    .where(
      scoped(
        schema.lead.organizationId,
        organizationId,
        eq(schema.lead.contactId, contactId)
      )
    );
}

export async function appendLeadNote(
  organizationId: string,
  contactId: string,
  note: string
): Promise<void> {
  const db = getDb();
  const rows = await db
    .select({ id: schema.contact.id, notes: schema.contact.notes })
    .from(schema.contact)
    .where(
      scoped(
        schema.contact.organizationId,
        organizationId,
        eq(schema.contact.id, contactId)
      )
    )
    .limit(1);
  const contact = rows[0];
  if (!contact) return;
  const stamped = `[IA] ${note}`;
  await db
    .update(schema.contact)
    .set({
      notes: contact.notes ? `${contact.notes}\n${stamped}` : stamped,
      updatedAt: new Date(),
    })
    .where(
      scoped(
        schema.contact.organizationId,
        organizationId,
        eq(schema.contact.id, contact.id)
      )
    );
}
