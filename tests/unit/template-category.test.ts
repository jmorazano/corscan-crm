import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  categoryLabel,
  categoryNotice,
  categoryPatch,
  normalizeCategory,
} from "@/lib/template-category";

/**
 * Fix dic-2026 (Altos de Calamuchita): Meta pasó `reserva_recibida` de
 * UTILITY a MARKETING y los avisos al equipo empezaron a rebotar con 131049,
 * pero el CRM seguía mostrando «UTILITY»: el sync solo leía el estado.
 */

describe("categoryPatch", () => {
  it("Meta la recategorizó y lo informa → categoría nueva + anterior", () => {
    expect(
      categoryPatch(
        { category: "UTILITY", previousCategory: null },
        { category: "MARKETING", previous_category: "UTILITY" }
      )
    ).toEqual({ category: "MARKETING", previousCategory: "UTILITY" });
  });

  it("sin previous_category pero distinta → la anterior es la guardada", () => {
    expect(
      categoryPatch(
        { category: "UTILITY", previousCategory: null },
        { category: "marketing" }
      )
    ).toEqual({ category: "MARKETING", previousCategory: "UTILITY" });
  });

  it("ya sincronizada → nada que escribir", () => {
    expect(
      categoryPatch(
        { category: "MARKETING", previousCategory: "UTILITY" },
        { category: "MARKETING", previous_category: "UTILITY" }
      )
    ).toBeNull();
    expect(
      categoryPatch(
        { category: "UTILITY", previousCategory: null },
        { category: "UTILITY" }
      )
    ).toBeNull();
  });

  it("ya marcada y Meta deja de mandar previous_category → se conserva la marca", () => {
    expect(
      categoryPatch(
        { category: "MARKETING", previousCategory: "UTILITY" },
        { category: "MARKETING" }
      )
    ).toBeNull();
  });

  it("vuelve a la categoría original → se limpia la marca", () => {
    expect(
      categoryPatch(
        { category: "MARKETING", previousCategory: "UTILITY" },
        { category: "UTILITY", previous_category: "MARKETING" }
      )
    ).toEqual({ category: "UTILITY", previousCategory: "MARKETING" });
    expect(
      categoryPatch(
        { category: "MARKETING", previousCategory: "UTILITY" },
        { category: "UTILITY", previous_category: "UTILITY" }
      )
    ).toEqual({ category: "UTILITY", previousCategory: null });
  });

  it("categoría ausente o desconocida → jamás se borra la que hay", () => {
    expect(categoryPatch({ category: "UTILITY", previousCategory: null }, {})).toBeNull();
    expect(
      categoryPatch(
        { category: "UTILITY", previousCategory: null },
        { category: "OTRA_COSA" }
      )
    ).toBeNull();
  });
});

describe("categoryNotice y etiquetas", () => {
  it("UTILITY → MARKETING explica el costo y el tope por número", () => {
    const notice = categoryNotice("MARKETING", "UTILITY");
    expect(notice).toContain("Meta la pasó de Utilidad a Marketing");
    expect(notice).toContain("no se entregan");
  });

  it("sin cambio → sin aviso", () => {
    expect(categoryNotice("MARKETING", null)).toBeNull();
    expect(categoryNotice("UTILITY", "UTILITY")).toBeNull();
  });

  it("MARKETING → UTILITY solo cuenta el cambio", () => {
    expect(categoryNotice("UTILITY", "MARKETING")).toBe(
      "Meta la pasó de Marketing a Utilidad."
    );
  });

  it("normaliza y traduce", () => {
    expect(normalizeCategory(" utility ")).toBe("UTILITY");
    expect(normalizeCategory(3)).toBeNull();
    expect(categoryLabel("MARKETING")).toBe("Marketing");
    expect(categoryLabel("RARA")).toBe("RARA");
  });
});

/* ---------- sync y webhook (I/O mockeado) ---------- */

const graphMock = vi.fn();
const credsByOrgMock = vi.fn();
const credsListMock = vi.fn();

vi.mock("@/lib/meta/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/meta/client")>();
  return { ...actual, graphRequest: (...args: unknown[]) => graphMock(...args) };
});

vi.mock("@/server/whatsapp/credentials", () => ({
  getCredentialsByOrg: (...args: unknown[]) => credsByOrgMock(...args),
  getCredentialsListByWabaId: (...args: unknown[]) => credsListMock(...args),
  markReconnectRequired: () => Promise.resolve(),
}));

let localRows: Record<string, unknown>[] = [];
const updates: Record<string, unknown>[] = [];

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => ({
      select: () => ({
        from: () => ({ where: () => Promise.resolve(localRows) }),
      }),
      update: () => ({
        set: (set: Record<string, unknown>) => ({
          where: () => {
            updates.push(set);
            return Promise.resolve();
          },
        }),
      }),
    }),
  };
});

beforeAll(() => {
  process.env.APP_BASE_URL = "http://localhost:3000";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-test";
});

beforeEach(() => {
  graphMock.mockReset();
  credsByOrgMock.mockReset();
  credsListMock.mockReset();
  updates.length = 0;
  localRows = [];
});

function row(over: Record<string, unknown>) {
  return {
    id: "tpl_1",
    organizationId: "org_a",
    name: "reserva_recibida",
    language: "es_AR",
    category: "UTILITY",
    previousCategory: null,
    status: "approved",
    waTemplateId: "111",
    ...over,
  };
}

describe("syncTemplates lee la categoría", () => {
  it("pide category y previous_category, pagina y escribe la recategorización", async () => {
    credsByOrgMock.mockResolvedValue({ wabaId: "waba_1", token: "tok" });
    localRows = [
      row({}),
      row({ id: "tpl_2", name: "pago", waTemplateId: "222" }),
    ];
    graphMock
      .mockResolvedValueOnce({
        data: [
          {
            id: "111",
            name: "reserva_recibida",
            language: "es_AR",
            status: "APPROVED",
            category: "MARKETING",
            previous_category: "UTILITY",
          },
        ],
        paging: { cursors: { after: "CUR" }, next: "https://graph/next" },
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: "222",
            name: "pago",
            language: "es_AR",
            status: "APPROVED",
            category: "UTILITY",
          },
        ],
        paging: { cursors: { after: "FIN" } },
      });

    const { syncTemplates } = await import("@/server/whatsapp/templates");
    const n = await syncTemplates("org_a");

    expect(graphMock).toHaveBeenCalledTimes(2);
    const firstPath = String(graphMock.mock.calls[0]![0]);
    expect(firstPath).toContain("waba_1/message_templates?");
    expect(firstPath).toContain("previous_category");
    expect(String(graphMock.mock.calls[1]![0])).toContain("after=CUR");
    // solo la recategorizada se escribe; el estado igual no se pisa
    expect(n).toBe(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      category: "MARKETING",
      previousCategory: "UTILITY",
    });
    expect(updates[0]!.status).toBeUndefined();
  });

  it("cambio de estado sin cambio de categoría → como antes", async () => {
    credsByOrgMock.mockResolvedValue({ wabaId: "waba_1", token: "tok" });
    localRows = [row({ status: "pending" })];
    graphMock.mockResolvedValueOnce({
      data: [
        {
          id: "111",
          name: "reserva_recibida",
          language: "es_AR",
          status: "APPROVED",
          category: "UTILITY",
        },
      ],
    });
    const { syncTemplates } = await import("@/server/whatsapp/templates");
    expect(await syncTemplates("org_a")).toBe(1);
    expect(updates[0]).toMatchObject({ status: "approved", rejectionReason: null });
    expect(updates[0]!.category).toBeUndefined();
  });
});

describe("webhook template_category_update", () => {
  it("aplica new_category en cada org de la WABA", async () => {
    credsListMock.mockResolvedValue([{ organizationId: "org_a" }]);
    localRows = [row({})];
    const { applyTemplateCategoryEvent } = await import(
      "@/server/whatsapp/templates"
    );
    await applyTemplateCategoryEvent("waba_1", {
      message_template_id: 111,
      message_template_name: "reserva_recibida",
      message_template_language: "es_AR",
      previous_category: "UTILITY",
      new_category: "MARKETING",
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      category: "MARKETING",
      previousCategory: "UTILITY",
    });
  });

  it("aviso anticipado (correct_category, sin new_category) → no toca nada", async () => {
    credsListMock.mockResolvedValue([{ organizationId: "org_a" }]);
    localRows = [row({})];
    const { applyTemplateCategoryEvent } = await import(
      "@/server/whatsapp/templates"
    );
    await applyTemplateCategoryEvent("waba_1", {
      message_template_id: 111,
      message_template_name: "reserva_recibida",
      message_template_language: "es_AR",
      correct_category: "MARKETING",
    });
    expect(credsListMock).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it("plantilla recreada con otro id → el evento no es suyo", async () => {
    credsListMock.mockResolvedValue([{ organizationId: "org_a" }]);
    localRows = [row({ waTemplateId: "999" })];
    const { applyTemplateCategoryEvent } = await import(
      "@/server/whatsapp/templates"
    );
    await applyTemplateCategoryEvent("waba_1", {
      message_template_id: 111,
      message_template_name: "reserva_recibida",
      message_template_language: "es_AR",
      new_category: "MARKETING",
    });
    expect(updates).toHaveLength(0);
  });
});
