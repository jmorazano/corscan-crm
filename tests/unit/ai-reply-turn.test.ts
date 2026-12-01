import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { chatJson, endWithReplyTurn, REPLY_NOW_NOTICE, SYSTEM_NOTICE_PREFIX, type ChatMessage } from "@/lib/ai";
import { aiMockCompletion, MOCK_PREFILL_CONTINUATION } from "@/server/dev/ai-mock";

/**
 * 1-dic-2026: con Claude, un pedido que termina en `assistant` (o en
 * `assistant` + avisos `system`, que OpenRouter saca a `system`) es prefill:
 * el modelo continúa el mensaje en vez de contestar el JSON.
 */

const sys = (content: string): ChatMessage => ({ role: "system", content });
const user = (content: string): ChatMessage => ({ role: "user", content });
const asst = (content: string): ChatMessage => ({ role: "assistant", content });

describe("endWithReplyTurn", () => {
  it("no toca un pedido que ya termina en el cliente", () => {
    const m = [sys("prompt"), user("hola"), asst("¿fechas?"), user("del 3 al 5")];
    expect(endWithReplyTurn(m)).toEqual(m);
  });

  it("agrega el aviso si termina en un mensaje del agente (seguimiento, retoma)", () => {
    const out = endWithReplyTurn([sys("prompt"), user("hola"), asst("¿fechas?")]);
    expect(out.at(-1)).toEqual({ role: "user", content: REPLY_NOW_NOTICE });
    expect(out.at(-2)).toEqual(asst("¿fechas?"));
  });

  it("las correcciones de sistema detrás del agente pasan a un único aviso en rol usuario", () => {
    const out = endWithReplyTurn([
      sys("prompt"),
      user("hola"),
      asst('{"action":"reply","text":"Busco opciones"}'),
      sys("Consultá ahora antes de prometer."),
      sys("Y respondé en JSON."),
    ]);
    expect(out).toHaveLength(4);
    expect(out.at(-1)).toEqual({
      role: "user",
      content: `${SYSTEM_NOTICE_PREFIX}\nConsultá ahora antes de prometer.\n\nY respondé en JSON.`,
    });
  });

  it("un resultado de herramienta en rol usuario ya cierra bien", () => {
    const m = [sys("prompt"), user("hola"), asst('{"action":"search"}'), user("[HERRAMIENTA] 2 opciones")];
    expect(endWithReplyTurn(m)).toEqual(m);
  });

  it("no muta la lista original", () => {
    const m = [sys("prompt"), asst("x")];
    endWithReplyTurn(m);
    expect(m).toHaveLength(2);
  });
});

describe("chatJson con un modelo que continúa el prefill (como Claude)", () => {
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

  /** Proveedor falso: si el pedido termina en el agente, continúa (texto); si no, JSON. */
  function claudeLike(firstAnswer: string) {
    let calls = 0;
    return vi.fn().mockImplementation(async (_url: string, init: { body: string }) => {
      calls++;
      const { messages } = JSON.parse(init.body) as { messages: ChatMessage[] };
      const lastTurn = [...messages].reverse().find((m) => m.role !== "system");
      const content = lastTurn?.role === "assistant" ? MOCK_PREFILL_CONTINUATION : calls === 1 ? firstAnswer : '{"ok":true}';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    });
  }

  it("el reintento por formato ya no termina en el agente y se recupera", async () => {
    const fetchMock = claudeLike("esto no es JSON");
    vi.stubGlobal("fetch", fetchMock);
    const r = await chatJson({ token: "t", model: "anthropic/claude-sonnet-4.5", judgeModel: "j" }, z.object({ ok: z.boolean() }), [
      sys("Respondé JSON"),
      user("hola"),
    ]);
    expect(r).toMatchObject({ ok: true, data: { ok: true } });
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body as string) as { messages: ChatMessage[] };
    expect(second.messages.at(-1)!.role).toBe("user");
    expect(String(second.messages.at(-1)!.content)).toContain("STRICT");
  });

  it("una corrección del turno (assistant + system) se contesta", async () => {
    vi.stubGlobal("fetch", claudeLike('{"ok":true}'));
    const r = await chatJson({ token: "t", model: "anthropic/claude-sonnet-4.5", judgeModel: "j" }, z.object({ ok: z.boolean() }), [
      sys("Respondé JSON"),
      user("hola"),
      asst('{"action":"reply","text":"Busco opciones"}'),
      sys("Consultá ahora antes de prometer."),
    ]);
    expect(r).toMatchObject({ ok: true });
  });
});

describe("ai-mock", () => {
  it("continúa un pedido que termina en el agente", () => {
    expect(aiMockCompletion([sys("prompt"), user("hola"), asst("¿fechas?")])).toBe(MOCK_PREFILL_CONTINUATION);
  });
  it("lee los avisos del CRM como sistema", () => {
    const out = aiMockCompletion(endWithReplyTurn([sys("prompt"), user("hola"), asst("x"), sys("STRICT: formato")]));
    expect(out).not.toBe(MOCK_PREFILL_CONTINUATION);
  });
});
