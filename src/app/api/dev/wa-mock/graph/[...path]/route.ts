import { mockGuard } from "@/lib/dev-guard";
import { getEnv } from "@/lib/env";
import { isMockMediaId, mockMediaFor } from "@/server/dev/wa-mock-media";
import { scheduleSyncDelivery } from "@/server/dev/wa-mock-history";
import { getCredentialsByPhoneNumberId } from "@/server/whatsapp/credentials";
import {
  getWaMockState,
  nextN,
  type MockTemplate,
} from "@/server/dev/wa-mock-state";

/**
 * Imitación de la Graph API (contrato mocks.md). El cliente real apunta aquí
 * cuando META_GRAPH_BASE_URL = <app>/api/dev/wa-mock/graph — el código de
 * producción no sabe que habla con un mock.
 */
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ path: string[] }> };

function bearerToken(req: Request): string {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}

function invalidTokenResponse(): Response {
  return Response.json(
    {
      error: {
        message: "Invalid OAuth access token - Cannot parse access token",
        type: "OAuthException",
        code: 190,
        fbtrace_id: "mock",
      },
    },
    { status: 401 }
  );
}

/** Plantilla que el mock no conoce (p. ej. creada antes de reiniciar). */
function templateMissing(): Response {
  return Response.json(
    { error: { message: "Template does not exist", type: "OAuthException", code: 100 } },
    { status: 400 }
  );
}

/** Quita el segmento de versión (v25.0/...) si viene en la ruta. */
function normalizePath(path: string[]): string[] {
  return path[0] && /^v\d+/.test(path[0]) ? path.slice(1) : path;
}

export async function GET(req: Request, ctx: Params) {
  const guard = mockGuard();
  if (guard) return guard;
  const path = normalizePath((await ctx.params).path);

  // GET oauth/access_token?code=… → intercambio de Embedded Signup.
  // No lleva Authorization: se autentica por query, igual que el real.
  if (path.length === 2 && path[0] === "oauth" && path[1] === "access_token") {
    const code = new URL(req.url).searchParams.get("code") ?? "";
    if (code.endsWith("-invalid")) {
      return Response.json(
        {
          error: {
            message: "This authorization code has expired.",
            type: "OAuthException",
            code: 100,
            fbtrace_id: "mock",
          },
        },
        { status: 400 }
      );
    }
    return Response.json({
      access_token: `mock-es-token-${code}`,
      token_type: "bearer",
      expires_in: 5184000,
    });
  }

  const token = bearerToken(req);
  if (token.endsWith("-invalid")) return invalidTokenResponse();

  // GET {wabaId}/message_templates → lista para el sync
  if (path.length === 2 && path[1] === "message_templates") {
    const state = getWaMockState();
    return Response.json({
      data: state.templates.map((t) => ({
        id: t.id,
        name: t.name,
        language: t.language,
        category: t.category,
        ...(t.previousCategory ? { previous_category: t.previousCategory } : {}),
        status: t.status,
        components: [{ type: "BODY", text: t.body }],
      })),
    });
  }

  // GET {templateId}?fields=status,… → estado tras una edición (052).
  if (path.length === 1 && path[0]!.startsWith("tplmock_")) {
    const tpl = getWaMockState().templates.find((t) => t.id === path[0]);
    if (!tpl) return templateMissing();
    return Response.json({
      id: tpl.id,
      name: tpl.name,
      language: tpl.language,
      category: tpl.category,
      status: tpl.status,
      components: tpl.components,
      edits: tpl.edits ?? 0,
    });
  }

  // GET {wabaId}/phone_numbers → descubrimiento del número en coexistence
  // (el simulate() del wizard manda phoneNumberId null y el server descubre).
  // Exactamente 1 número: el camino feliz; los casos 0/>1 se cubren en unit
  // tests con fetch mockeado.
  if (path.length === 2 && path[1] === "phone_numbers") {
    return Response.json({
      data: [
        {
          id: "pn_mock_1",
          display_phone_number: "+52 55 0000 0000",
          verified_name: "Número de prueba Vocero",
          // El flujo de coexistence siempre conecta un número de la app.
          is_on_biz_app: true,
        },
      ],
    });
  }

  // GET {mediaId} → handle del adjunto (020). El binario NO vive acá: el
  // real está en lookaside.fbcdn.net, así que se devuelve una URL a la ruta
  // /media del propio mock, igual que hace Meta con su CDN.
  if (path.length === 1 && isMockMediaId(path[0]!)) {
    const id = path[0]!;
    const media = mockMediaFor(id);
    const state = getWaMockState();
    const tooLarge = state.mediaTooLarge;
    if (tooLarge) state.mediaTooLarge = false;
    const base = getEnv().APP_BASE_URL.replace(/\/$/, "");
    return Response.json({
      messaging_product: "whatsapp",
      id,
      url: `${base}/api/dev/wa-mock/media/${id}`,
      mime_type: media.mimeType,
      sha256: "mock",
      file_size: tooLarge ? 64 * 1024 * 1024 : media.bytes.byteLength,
    });
  }

  // GET {phoneNumberId}?fields=... → validación del wizard
  if (path.length === 1) {
    return Response.json({
      display_phone_number: "+52 55 0000 0000",
      verified_name: "Número de prueba Vocero",
      is_on_biz_app: getWaMockState().onBizApp,
      id: path[0],
    });
  }

  return Response.json({});
}

export async function POST(req: Request, ctx: Params) {
  const guard = mockGuard();
  if (guard) return guard;
  const path = normalizePath((await ctx.params).path);
  const token = bearerToken(req);
  if (token.endsWith("-invalid")) return invalidTokenResponse();

  // POST {appId}/uploads → sesión de la Resumable Upload API (008). Va antes
  // del parseo JSON: el paso 2 llega con body binario.
  if (path.length === 2 && path[1] === "uploads") {
    const state = getWaMockState();
    if (state.failUploads) {
      state.failUploads = false;
      return Response.json(
        {
          error: {
            message: "Service temporarily unavailable",
            type: "OAuthException",
            code: 2,
            fbtrace_id: "mock",
          },
        },
        { status: 500 }
      );
    }
    return Response.json({ id: `upload:mock-${nextN()}` });
  }

  // POST upload:mock-… → subida binaria; responde el handle del ejemplo.
  if (path.length === 1 && path[0]!.startsWith("upload:")) {
    await req.arrayBuffer().catch(() => null);
    return Response.json({ h: `MOCK_HANDLE:${path[0]!.slice("upload:".length)}` });
  }

  // POST {phoneNumberId}/media → subida multipart de un adjunto (026). Va
  // antes del parseo JSON: el cuerpo es multipart.
  if (path.length === 2 && path[1] === "media") {
    return mockMediaUpload(req, path[0]!);
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

  // POST {phoneNumberId}/messages → registra en el outbox
  if (path.length === 2 && path[1] === "messages") {
    const state = getWaMockState();
    if (state.failNextSend || state.failSends > 0) {
      // Knob 014: Meta caída una vez (se auto-apaga) — el envío NO se
      // registra en el outbox, como un 500 real. 036: `failSends` = N veces.
      if (state.failNextSend) state.failNextSend = false;
      else state.failSends -= 1;
      return Response.json(
        {
          error: {
            message: "Service temporarily unavailable",
            type: "OAuthException",
            code: 2,
            fbtrace_id: "mock",
          },
        },
        { status: 500 }
      );
    }
    // 026: un adjunto por id tiene que referir a una subida real (como
    // Meta: un id inventado es «parámetro inválido»).
    const mediaType = String(body.type ?? "");
    if (["image", "video", "audio", "document"].includes(mediaType)) {
      const ref = (body[mediaType] ?? {}) as { id?: string; link?: string };
      if (!ref.link && !state.mediaUploads.some((u) => u.id === ref.id)) {
        return Response.json(
          {
            error: {
              message: "(#100) Invalid parameter",
              type: "OAuthException",
              code: 100,
              error_data: { details: `Media id ${String(ref.id)} not found` },
            },
          },
          { status: 400 }
        );
      }
    }
    const n = nextN();
    const to = String(body.to ?? "");
    const waMessageId = `wamid.mock.out.${n}`;
    state.outbox.push({
      n,
      waMessageId,
      phoneNumberId: path[0]!,
      to,
      type: String(body.type ?? "text"),
      body,
      at: new Date().toISOString(),
    });
    // Knob 004 (research D3/D11): emula la normalización de Meta — para un
    // `to` mexicano moderno (52 + 10 dígitos) el wa_id vuelve con el 1
    // legacy (521…), igual que la API real con usuarios legacy. Permite
    // conducir la rama de reconciliación en E2E; el resto ecoa el input.
    const waId = /^52\d{10}$/.test(to) ? `521${to.slice(2)}` : to;
    return Response.json({
      messaging_product: "whatsapp",
      contacts: [{ input: body.to, wa_id: waId }],
      messages: [{ id: waMessageId }],
    });
  }

  // POST {wabaId}/message_templates → alta de plantilla (queda PENDING)
  if (path.length === 2 && path[1] === "message_templates") {
    const state = getWaMockState();
    const bodyComponent = (
      body.components as { type?: string; text?: string }[] | undefined
    )?.find((c) => (c.type ?? "").toUpperCase() === "BODY");
    const tpl: MockTemplate = {
      id: `tplmock_${nextN()}`,
      name: String(body.name ?? ""),
      language: String(body.language ?? "es_MX"),
      category: String(body.category ?? "UTILITY"),
      status: "PENDING",
      body: bodyComponent?.text ?? "",
      components: body.components,
    };
    state.templates.push(tpl);
    return Response.json({ id: tpl.id, status: "PENDING", category: tpl.category });
  }

  // POST {templateId} → edición (052). Como Meta: reemplaza TODOS los
  // componentes, no edita las que están en revisión ni cambia la categoría
  // de una aprobada, y la plantilla vuelve a revisión (PENDING).
  if (path.length === 1 && path[0]!.startsWith("tplmock_")) {
    const state = getWaMockState();
    if (state.failTemplateEdit) {
      state.failTemplateEdit = false;
      return Response.json(
        {
          error: {
            message:
              "Message template has reached the maximum number of edits allowed",
            type: "OAuthException",
            code: 100,
            error_subcode: 2388299,
            fbtrace_id: "mock",
          },
        },
        { status: 400 }
      );
    }
    const tpl = state.templates.find((t) => t.id === path[0]);
    if (!tpl) return templateMissing();
    if (tpl.status === "PENDING") {
      return Response.json(
        { error: { message: "Template is in review and can't be edited", code: 100 } },
        { status: 400 }
      );
    }
    if (body.category !== undefined && tpl.status === "APPROVED") {
      return Response.json(
        { error: { message: "Category of an approved template can't be edited", code: 100 } },
        { status: 400 }
      );
    }
    const bodyComponent = (
      body.components as { type?: string; text?: string }[] | undefined
    )?.find((c) => (c.type ?? "").toUpperCase() === "BODY");
    if (body.category !== undefined) tpl.category = String(body.category);
    tpl.body = bodyComponent?.text ?? tpl.body;
    tpl.components = body.components;
    tpl.status = "PENDING";
    tpl.edits = (tpl.edits ?? 0) + 1;
    return Response.json({ success: true });
  }

  // POST {wabaId}/subscribed_apps → suscripción (con o sin override)
  if (path.length === 2 && path[1] === "subscribed_apps") {
    return Response.json({ success: true });
  }

  // POST {phoneNumberId}/smb_app_data → sync de coexistence (017): responde
  // el request_id y entrega los webhooks en segundo plano.
  if (path.length === 2 && path[1] === "smb_app_data") {
    const syncType = String(body.sync_type ?? "");
    if (syncType !== "history" && syncType !== "smb_app_state_sync") {
      return Response.json(
        { error: { message: "Invalid sync_type", type: "OAuthException", code: 100 } },
        { status: 400 }
      );
    }
    // Como Meta el 26-nov-2026: el segundo pedido de sync de un número.
    if (getWaMockState().historySyncLimit) {
      return Response.json(
        {
          error: {
            message:
              "(#4) Application request limit reached: Synchronization Request limit exceeded: You have exceeded the maximum number of times to call the synchronization api for this phone number.",
            type: "OAuthException",
            code: 4,
          },
        },
        { status: 400 }
      );
    }
    // Aceptado, pero el historial no llega nunca (la agenda sí).
    if (syncType === "history" && getWaMockState().historySilent) {
      return Response.json({ messaging_product: "whatsapp", request_id: `syncreq_${nextN()}` });
    }
    const creds = await getCredentialsByPhoneNumberId(path[0]!);
    scheduleSyncDelivery({
      wabaId: creds?.wabaId ?? "WABA-MOCK",
      phoneNumberId: path[0]!,
      syncType,
    });
    return Response.json({ messaging_product: "whatsapp", request_id: `syncreq_${nextN()}` });
  }

  return Response.json({});
}

export async function DELETE(req: Request, ctx: Params) {
  const guard = mockGuard();
  if (guard) return guard;
  const token = bearerToken(req);
  if (token.endsWith("-invalid")) return invalidTokenResponse();
  const { path } = await ctx.params;

  // DELETE {wabaId}/message_templates?name=…[&hsm_id=…] → borrado. Como en
  // Meta: sin hsm_id se van TODOS los idiomas de ese nombre; un nombre que no
  // existe responde 404 (el servicio lo trata como "ya borrada").
  if (path.length === 2 && path[1] === "message_templates") {
    const url = new URL(req.url);
    const name = url.searchParams.get("name") ?? "";
    const hsmId = url.searchParams.get("hsm_id");
    const state = getWaMockState();
    const before = state.templates.length;
    state.templates = state.templates.filter(
      (t) => !(t.name === name && (!hsmId || t.id === hsmId))
    );
    if (state.templates.length === before) {
      return Response.json(
        { error: { message: "Template name does not exist in the translation", code: 100 } },
        { status: 404 }
      );
    }
    return Response.json({ success: true });
  }

  return Response.json({ success: true });
}

/** MIME que acepta `POST {pn}/media` (mensaje de error real de Meta). */
const MOCK_UPLOAD_TYPES = [
  "audio/aac",
  "audio/mp4",
  "audio/mpeg",
  "audio/amr",
  "audio/ogg",
  "application/vnd.ms-powerpoint",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/pdf",
  "text/plain",
  "application/vnd.ms-excel",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/3gpp",
];

/** 026: `POST {pn}/media` — valida el multipart como Meta y guarda la subida. */
async function mockMediaUpload(req: Request, phoneNumberId: string): Promise<Response> {
  const state = getWaMockState();
  const fail = (message: string, code: number, details?: string) =>
    Response.json(
      {
        error: {
          message,
          type: "OAuthException",
          code,
          ...(details ? { error_data: { details } } : {}),
          fbtrace_id: "mock",
        },
      },
      { status: 400 }
    );
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail("(#100) The parameter messaging_product is required.", 100);
  }
  if (form.get("messaging_product") !== "whatsapp") {
    return fail("(#100) The parameter messaging_product is required.", 100);
  }
  const type = String(form.get("type") ?? "");
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return fail("(#100) The parameter file is required.", 100);
  }
  if (!MOCK_UPLOAD_TYPES.includes(type)) {
    return fail(
      `(#100) Param file must be a file with one of the following types: ${MOCK_UPLOAD_TYPES.join(", ")}. Received file of type '${type}'.`,
      100
    );
  }
  if (state.mediaUploadFails) {
    state.mediaUploadFails = false;
    return fail("(#131053) Media upload error", 131053, "Unsupported file type or codec");
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = `mediaup_${nextN()}`;
  state.mediaUploads.push({
    id,
    phoneNumberId,
    type,
    fileName: file.name,
    size: bytes.byteLength,
    head: Buffer.from(bytes.subarray(0, 8)).toString("hex"),
    at: new Date().toISOString(),
  });
  return Response.json({ id });
}

