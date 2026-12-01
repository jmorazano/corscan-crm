import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftFollowUp, FOLLOW_UP_NUDGE } from "@/server/ai/follow-up";
import { aiMockCompletion } from "@/server/dev/ai-mock";
import { eventText } from "@/lib/conversation-events";

/**
 * Seguimientos de Distrito (1-dic-2026): con Claude, el pedido que terminaba
 * en el último mensaje del agente se CONTINUABA en vez de devolver el JSON, y
 * salía el texto fijo de respaldo («¿Pudiste ver lo que te pasé?») aunque el
 * cliente ya había mandado lo que se le pidió.
 */

const profile = { name: "Javier", tone: null, instructions: null };
const config = { token: "token-test", model: "anthropic/claude-sonnet-4.5", judgeModel: "juez" };

let seq = 0;
function msg(direction: "in" | "out", text: string) {
  seq++;
  return {
    id: `msg_${seq}`,
    direction,
    type: "text",
    text,
    status: direction === "out" ? "read" : "delivered",
    mediaState: null,
    mediaSummary: null,
    details: null,
  } as never;
}

const history = [msg("in", "Bueno en el día consigo dos nuevos"), msg("out", "Perfecto, esperamos esos perfiles.")];

const input = {
  aiConfig: config,
  profile,
  step: 1 as const,
  greetingName: "Rocio",
  fallback: "¡Hola, Rocio! 😊 ¿Pudiste ver lo que te pasé?",
  history,
  contactPhone: "5493510000000",
};

const ok = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("draftFollowUp", () => {
  beforeEach(() => {
    vi.stubEnv("APP_BASE_URL", "http://localhost:3000");
    vi.stubEnv("DATABASE_URL", "postgresql://t:t@localhost:5432/t");
    vi.stubEnv("BETTER_AUTH_SECRET", "secret-de-test-suficiente");
    vi.stubEnv("ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
    vi.stubEnv("META_WEBHOOK_VERIFY_TOKEN", "verify-test");
    vi.stubEnv("OPENROUTER_BASE_URL", "http://mock");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("el pedido termina en un turno del usuario, no en el último mensaje del agente", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(ok('{"action":"reply","text":"¡Hola, Rocio! ¿Cómo vas con los perfiles?"}'));
    vi.stubGlobal("fetch", fetchMock);
    const draft = await draftFollowUp(input);
    expect(draft).toEqual({ kind: "text", text: "¡Hola, Rocio! ¿Cómo vas con los perfiles?", source: "agent" });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    const last = body.messages[body.messages.length - 1];
    expect(last).toEqual({ role: "user", content: FOLLOW_UP_NUDGE });
    expect(body.messages[body.messages.length - 2].role).toBe("assistant");
  });

  it("si el modelo no lo redacta, NO sale el respaldo genérico", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => ok("\n\nMientras tanto, ¿algo más?"));
    vi.stubGlobal("fetch", fetchMock);
    const draft = await draftFollowUp(input);
    expect(draft).toEqual({ kind: "failed", reason: "respondió en un formato inválido" });
  });

  it("proveedor caído → failed, sin respaldo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response("boom", { status: 500 })));
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    try {
      const draft = await draftFollowUp(input);
      expect(draft).toEqual({ kind: "failed", reason: "el proveedor de IA no respondió" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("una guarda que toca el texto sigue usando el respaldo", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(ok('{"action":"reply","text":"¡Hola! La cabaña sale $85.000."}')));
    const draft = await draftFollowUp(input);
    expect(draft).toMatchObject({ kind: "text", source: "fallback", text: input.fallback });
  });

  it("sin IA configurada usa el respaldo (no hay modelo que lo redacte)", async () => {
    const draft = await draftFollowUp({ ...input, aiConfig: null });
    expect(draft).toMatchObject({ kind: "text", source: "fallback" });
  });
});

describe("ai-mock imita a Claude", () => {
  it("continúa un pedido que termina en el agente; con el aviso al final responde JSON", () => {
    const system = "[SEGUIMIENTO] Eres \"Javier\"… seguimiento 1 de 2. Saludalo por su nombre: Rocio.";
    const base = [
      { role: "system" as const, content: system },
      { role: "user" as const, content: "consigo dos nuevos" },
      { role: "assistant" as const, content: "Perfecto" },
    ];
    expect(() => JSON.parse(aiMockCompletion(base))).toThrow();
    const out = JSON.parse(aiMockCompletion([...base, { role: "user", content: FOLLOW_UP_NUDGE }]));
    expect(out).toMatchObject({ action: "reply" });
    expect(out.text).toContain("Rocio");
  });
});

describe("línea del hilo", () => {
  it("explica que la IA no lo pudo redactar", () => {
    const { text, tone } = eventText(
      {
        kind: "ai_follow_up",
        reason: "draft_failed",
        actorName: null,
        details: { step: 1, detail: "el proveedor de IA no respondió" },
      },
      (iso) => iso
    );
    expect(text).toBe("El seguimiento 1 no se mandó: la IA no lo pudo redactar (el proveedor de IA no respondió).");
    expect(tone).toBe("error");
  });
});
