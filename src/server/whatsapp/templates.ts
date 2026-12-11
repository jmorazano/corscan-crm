import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { authorName } from "@/server/inbox/author";
import { newId } from "@/lib/db/ids";
import { getEnv } from "@/lib/env";
import { validateHeaderImage } from "@/lib/template-header";
import {
  graphRequest,
  MetaApiError,
  normalizeRecipient,
  uploadResumable,
} from "@/lib/meta/client";
import { scoped } from "@/lib/db/tenant";
import { publish } from "@/server/events/bus";
import {
  getCredentialsByOrg,
  getCredentialsListByWabaId,
  markReconnectRequired,
} from "@/server/whatsapp/credentials";
import { callGraphSend, SendError } from "@/server/inbox/send";
import { isWindowOpen } from "@/server/inbox/window";
import { serializeMessage } from "@/server/inbox/ingest";
import { releaseQuota, reserveQuota } from "@/server/campaigns/quota";
import type { WebhookValue } from "@/server/inbox/webhook";

/** Errores tipados del servicio de plantillas → HTTP en la capa de API. */
export class TemplateError extends Error {
  code:
    | "not_connected"
    | "reconnect_required"
    | "invalid"
    | "not_found"
    | "meta_error"
    | "meta_unavailable"
    | "in_use"
    | "not_editable";

  /** Datos extra para el cliente (p. ej. las campañas que bloquean el borrado). */
  extra: Record<string, unknown> | undefined;

  constructor(
    code: TemplateError["code"],
    message: string,
    extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = "TemplateError";
    this.code = code;
    this.extra = extra;
  }
}

const TEMPLATE_ERROR_STATUS: Record<TemplateError["code"], number> = {
  not_connected: 409,
  reconnect_required: 409,
  invalid: 422,
  not_found: 404,
  meta_error: 422,
  meta_unavailable: 503,
  in_use: 409,
  not_editable: 409,
};

export function templateErrorStatus(err: TemplateError): number {
  return TEMPLATE_ERROR_STATUS[err.code];
}

export {
  countVariables,
  renderBody,
  validateBodyVariables,
} from "@/lib/template-body";
import {
  countVariables,
  renderBody,
  originByKey,
  resolveExamples,
  resolveVariableValues,
  validateBodyVariables,
  VARIABLE_ORIGIN_KEYS,
} from "@/lib/template-body";
import { formatPhone } from "@/lib/utils";
import {
  editBlockingCampaigns,
  pruneApprovedEdits,
  sameBindings,
  templateEditability,
} from "@/lib/template-edit";
import { categoryNotice, categoryPatch } from "@/lib/template-category";

type TemplateRow = typeof schema.template.$inferSelect;

export function serializeTemplate(
  t: TemplateRow,
  headerMediaId?: string | null,
  now: Date = new Date()
) {
  return {
    id: t.id,
    name: t.name,
    language: t.language,
    category: t.category,
    // Fix dic-2026: categoría anterior si Meta la recategorizó + el aviso.
    previousCategory: t.previousCategory ?? null,
    categoryNotice: categoryNotice(t.category, t.previousCategory ?? null),
    body: t.body,
    status: t.status,
    rejectionReason: t.rejectionReason,
    headerImageUrl: headerMediaId ? headerMediaUrl(headerMediaId) : null,
    variableBindings: t.variableBindings ?? null,
    // Fix dic-2026: los ejemplos que vio Meta (null = creada antes del fix).
    variableExamples: t.variableExamples ?? null,
    // 052: si se puede editar y, si no, por qué y desde cuándo.
    edit: templateEditability(t.status, t.approvedEdits, now),
  };
}

/**
 * 009: valida los orígenes contra el cuerpo (mismos criterios en alta y
 * edición). Devuelve lo que se guarda: `null` si el cuerpo no tiene variables.
 */
function validateBindings(
  body: string,
  variables: string[] | undefined
): string[] | null {
  const variableError = validateBodyVariables(body);
  if (variableError) throw new TemplateError("invalid", variableError);
  const variableCount = countVariables(body);
  const bindings = variables ?? [];
  if (bindings.length !== variableCount) {
    throw new TemplateError(
      "invalid",
      variableCount === 0
        ? "El cuerpo no tiene variables: no corresponde definir orígenes"
        : `Definí el origen de cada variable del cuerpo (${variableCount})`
    );
  }
  for (const b of bindings) {
    if (!(VARIABLE_ORIGIN_KEYS as readonly string[]).includes(b)) {
      throw new TemplateError("invalid", `Origen de variable desconocido: ${b}`);
    }
  }
  return variableCount > 0 ? bindings : null;
}

/**
 * Fix dic-2026: ejemplos que viajan a Meta, uno por variable. El texto libre
 * exige uno escrito por el propietario (el revisor de Meta decide la
 * categoría leyendo el mensaje con estos valores). `null` sin variables.
 */
function validateExamples(
  bindings: string[] | null,
  examples: readonly string[] | undefined
): string[] | null {
  if (!bindings) return null;
  const resolved = resolveExamples(bindings, examples);
  if (!resolved.ok) throw new TemplateError("invalid", resolved.error);
  return resolved.values;
}

/**
 * Lo que vio Meta en una plantilla creada antes del fix de dic-2026 (sin
 * `variable_examples`): la muestra del catálogo, y en el texto libre la de
 * entonces.
 */
function legacyExamples(bindings: string[] | null): string[] | null {
  if (!bindings) return null;
  return bindings.map((b) =>
    b === "free_text" ? "una promo especial" : (originByKey(b)?.sample ?? "ejemplo")
  );
}

/** Componentes HEADER (imagen opcional) + BODY con ejemplos (008/009). */
function templateComponents(
  body: string,
  examples: string[] | null,
  headerHandle: string | null
) {
  return [
    ...(headerHandle
      ? [
          {
            type: "HEADER",
            format: "IMAGE",
            example: { header_handle: [headerHandle] },
          },
        ]
      : []),
    {
      type: "BODY",
      text: body,
      // Un ejemplo por variable: el revisor de Meta ve el mensaje como lo
      // verá el cliente y decide la categoría con eso (fix dic-2026).
      ...(examples && examples.length > 0
        ? { example: { body_text: [examples] } }
        : {}),
    },
  ];
}

/** MetaApiError → TemplateError (marca reconexión si el token venció). */
async function metaTemplateError(
  organizationId: string,
  err: unknown
): Promise<never> {
  if (err instanceof MetaApiError) {
    if (err.isAuthError) {
      await markReconnectRequired(organizationId);
      throw new TemplateError("reconnect_required", "El token expiró: reconecta el número");
    }
    if (err.status === 0 || err.status >= 500) {
      throw new TemplateError("meta_unavailable", "Meta no está disponible ahora");
    }
    throw new TemplateError("meta_error", err.message);
  }
  throw err;
}

/** Ruta RELATIVA del binario; el envío la absolutiza con APP_BASE_URL. */
export function headerMediaUrl(mediaId: string): string {
  return `/api/template-media/${mediaId}`;
}

/**
 * Listado con su media 1:1 (LEFT JOIN solo del id — jamás el blob) ya
 * serializado para la API.
 */
export async function listTemplates(organizationId: string) {
  const db = getDb();
  const rows = await db
    .select({
      template: schema.template,
      headerMediaId: schema.templateMedia.id,
    })
    .from(schema.template)
    .leftJoin(
      schema.templateMedia,
      eq(schema.templateMedia.templateId, schema.template.id)
    )
    .where(scoped(schema.template.organizationId, organizationId));
  return rows
    .sort((a, b) => b.template.createdAt.getTime() - a.template.createdAt.getTime())
    .map((r) => serializeTemplate(r.template, r.headerMediaId));
}

export type HeaderImageInput = { bytes: Buffer; mime: string };

/** Crea la plantilla y la manda a aprobación de Meta (FR-050; 008: con
 * encabezado de imagen opcional — el ejemplo sube por Resumable Upload). */
export async function createTemplate(
  organizationId: string,
  input: {
    name: string;
    language: string;
    category: string;
    body: string;
    headerImage?: HeaderImageInput;
    /** 009: origen de cada variable, posición i ↔ {{i+1}}. */
    variables?: string[];
    /** Fix dic-2026: ejemplo de cada variable (obligatorio en texto libre). */
    examples?: string[];
  }
): Promise<{ row: TemplateRow; headerMediaId: string | null }> {
  // 009: bindings obligatorios y exactos cuando el cuerpo tiene variables.
  const bindings = validateBindings(input.body, input.variables);
  const examples = validateExamples(bindings, input.examples);

  let headerImage: { bytes: Buffer; mime: "image/jpeg" | "image/png" } | null =
    null;
  if (input.headerImage) {
    const check = validateHeaderImage(
      input.headerImage.bytes,
      input.headerImage.mime
    );
    if (!check.ok) throw new TemplateError("invalid", check.error);
    headerImage = { bytes: input.headerImage.bytes, mime: check.mime };
  }

  const creds = await getCredentialsByOrg(organizationId);
  if (!creds) {
    throw new TemplateError("not_connected", "Conecta tu número de WhatsApp primero");
  }
  if (creds.status === "reconnect_required") {
    throw new TemplateError("reconnect_required", "Reconecta tu número antes de crear plantillas");
  }

  const name = input.name
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
  if (!name) throw new TemplateError("invalid", "Nombre de plantilla inválido");

  const appId = getEnv().META_APP_ID;
  if (headerImage && !appId) {
    throw new TemplateError(
      "invalid",
      "Esta instancia no tiene META_APP_ID configurado: no se pueden subir imágenes de encabezado"
    );
  }

  let waTemplateId: string | null = null;
  try {
    // Orden D5: primero Meta (upload del ejemplo + alta), después la BD —
    // un fallo acá no deja plantilla fantasma ni imagen huérfana.
    let headerHandle: string | null = null;
    if (headerImage) {
      headerHandle = await uploadResumable({
        appId: appId!,
        token: creds.token,
        bytes: headerImage.bytes,
        mime: headerImage.mime,
      });
    }
    const res = await graphRequest<{ id?: string; status?: string }>(
      `${creds.wabaId}/message_templates`,
      {
        method: "POST",
        token: creds.token,
        body: {
          name,
          language: input.language,
          category: input.category,
          components: templateComponents(input.body, examples, headerHandle),
        },
      }
    );
    waTemplateId = res.id ?? null;
  } catch (err) {
    await metaTemplateError(organizationId, err);
  }

  const db = getDb();
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(schema.template)
      .values({
        id: newId("template"),
        organizationId,
        name,
        language: input.language,
        category: input.category,
        body: input.body,
        status: "pending",
        waTemplateId,
        variableBindings: bindings,
        variableExamples: examples,
      })
      .onConflictDoUpdate({
        target: [
          schema.template.organizationId,
          schema.template.name,
          schema.template.language,
        ],
        set: {
          category: input.category,
          body: input.body,
          status: "pending",
          rejectionReason: null,
          waTemplateId,
          variableBindings: bindings,
          variableExamples: examples,
          // Plantilla nueva en Meta: la categoría la decide su revisión.
          previousCategory: null,
          updatedAt: new Date(),
        },
      })
      .returning();
    const row = inserted[0]!;

    // Reemplazo del media 1:1 en la MISMA tx: re-crear la plantilla con otra
    // imagen la sustituye; re-crearla sin imagen la elimina (la versión que
    // fue a revisión es de solo texto).
    await tx
      .delete(schema.templateMedia)
      .where(eq(schema.templateMedia.templateId, row.id));
    let headerMediaId: string | null = null;
    if (headerImage) {
      headerMediaId = newId("templateMedia");
      await tx.insert(schema.templateMedia).values({
        id: headerMediaId,
        organizationId,
        templateId: row.id,
        mime: headerImage.mime,
        byteSize: headerImage.bytes.byteLength,
        bytes: headerImage.bytes,
      });
    }
    return { row, headerMediaId };
  });
}

/** 052: qué hacer con el encabezado de imagen al editar. */
export type HeaderEdit =
  | { mode: "keep" }
  | { mode: "remove" }
  | { mode: "replace"; image: HeaderImageInput };

/**
 * 052: edita la plantilla en Meta (`POST /{template-id}`) y después en el
 * CRM. Meta reemplaza TODOS los componentes, así que la imagen que se
 * conserva vuelve a subir como ejemplo. Orden Meta-primero (como el alta):
 * si Meta falla, la fila local queda intacta. Reglas puras en
 * `src/lib/template-edit.ts`.
 */
export async function editTemplate(
  organizationId: string,
  templateId: string,
  input: {
    category: string;
    body: string;
    variables?: string[];
    /** Fix dic-2026: ejemplo de cada variable (obligatorio en texto libre). */
    examples?: string[];
    header: HeaderEdit;
  },
  now: Date = new Date()
): Promise<{ row: TemplateRow; headerMediaId: string | null }> {
  const db = getDb();
  const rows = await db
    .select({
      template: schema.template,
      mediaId: schema.templateMedia.id,
      mediaMime: schema.templateMedia.mime,
      mediaBytes: schema.templateMedia.bytes,
    })
    .from(schema.template)
    .leftJoin(
      schema.templateMedia,
      eq(schema.templateMedia.templateId, schema.template.id)
    )
    .where(
      scoped(
        schema.template.organizationId,
        organizationId,
        eq(schema.template.id, templateId)
      )
    )
    .limit(1);
  const current = rows[0];
  if (!current) throw new TemplateError("not_found", "Plantilla no encontrada");
  const template = current.template;

  const editability = templateEditability(
    template.status,
    template.approvedEdits,
    now
  );
  if (!editability.canEdit) {
    throw new TemplateError("not_editable", editability.message ?? "No se puede editar", {
      reason: editability.reason,
      nextEditAt: editability.nextEditAt,
    });
  }
  if (editability.categoryLocked && input.category !== template.category) {
    throw new TemplateError(
      "invalid",
      "Meta no permite cambiar la categoría de una plantilla aprobada"
    );
  }

  const bindings = validateBindings(input.body, input.variables);
  const examples = validateExamples(bindings, input.examples);

  let newImage: { bytes: Buffer; mime: "image/jpeg" | "image/png" } | null = null;
  if (input.header.mode === "replace") {
    const check = validateHeaderImage(
      input.header.image.bytes,
      input.header.image.mime
    );
    if (!check.ok) throw new TemplateError("invalid", check.error);
    newImage = { bytes: input.header.image.bytes, mime: check.mime };
  }
  const hadImage = current.mediaId !== null;
  const headerChanged =
    input.header.mode === "replace" || (input.header.mode === "remove" && hadImage);
  const bindingsUnchanged = sameBindings(template.variableBindings, bindings);
  // Cambiar solo los ejemplos también es un cambio (Meta revisa de nuevo).
  const examplesUnchanged = sameBindings(
    template.variableExamples ?? legacyExamples(template.variableBindings),
    examples
  );
  if (
    !headerChanged &&
    bindingsUnchanged &&
    examplesUnchanged &&
    input.body === template.body &&
    input.category === template.category
  ) {
    throw new TemplateError("invalid", "No cambiaste nada");
  }

  const campaigns = await db
    .select({
      id: schema.campaign.id,
      name: schema.campaign.name,
      status: schema.campaign.status,
    })
    .from(schema.campaign)
    .where(
      scoped(
        schema.campaign.organizationId,
        organizationId,
        and(
          eq(schema.campaign.templateId, templateId),
          inArray(schema.campaign.status, ["draft", "running", "paused"])
        )
      )
    )
    .limit(20);
  const blocking = editBlockingCampaigns(campaigns, bindingsUnchanged);
  if (blocking.length > 0) {
    throw new TemplateError(
      "in_use",
      blocking.some((c) => c.status !== "draft")
        ? "La plantilla la usa una campaña en curso o pausada: terminala o cancelala antes de editarla"
        : "Cambiaste las variables y la plantilla la usa un borrador de campaña: borralo o dejá las mismas variables",
      { campaigns: blocking }
    );
  }

  if (!template.waTemplateId) {
    throw new TemplateError(
      "invalid",
      "Esta plantilla no tiene su id de Meta: tocá Sincronizar y probá de nuevo"
    );
  }

  const creds = await getCredentialsByOrg(organizationId);
  if (!creds) {
    throw new TemplateError("not_connected", "Conecta tu número de WhatsApp primero");
  }
  if (creds.status === "reconnect_required") {
    throw new TemplateError("reconnect_required", "Reconecta tu número antes de editar plantillas");
  }

  // La imagen que se manda: la nueva, la que ya tenía (keep) o ninguna.
  const imageToSend: { bytes: Buffer; mime: string } | null =
    newImage ??
    (input.header.mode === "keep" && current.mediaBytes && current.mediaMime
      ? { bytes: current.mediaBytes, mime: current.mediaMime }
      : null);
  const appId = getEnv().META_APP_ID;
  if (imageToSend && !appId) {
    throw new TemplateError(
      "invalid",
      "Esta instancia no tiene META_APP_ID configurado: no se pueden subir imágenes de encabezado"
    );
  }

  let status: TemplateRow["status"] = "pending";
  let rejectionReason: string | null = null;
  try {
    const headerHandle = imageToSend
      ? await uploadResumable({
          appId: appId!,
          token: creds.token,
          bytes: imageToSend.bytes,
          mime: imageToSend.mime,
        })
      : null;
    await graphRequest(template.waTemplateId, {
      method: "POST",
      token: creds.token,
      body: {
        // La categoría de una aprobada no se manda (Meta la rechaza).
        ...(editability.categoryLocked ? {} : { category: input.category }),
        components: templateComponents(input.body, examples, headerHandle),
      },
    });
  } catch (err) {
    await metaTemplateError(organizationId, err);
  }

  // Estado que informa Meta tras la edición; si no se puede leer, pendiente.
  try {
    const remote = await graphRequest<{
      status?: string;
      rejected_reason?: string;
    }>(`${template.waTemplateId}?fields=status,rejected_reason`, {
      token: creds.token,
    });
    const mapped = mapMetaStatus(remote.status);
    if (mapped) {
      status = mapped;
      rejectionReason =
        mapped === "rejected" && remote.rejected_reason && remote.rejected_reason !== "NONE"
          ? remote.rejected_reason
          : null;
    }
  } catch {
    // Se queda en «pendiente»: el webhook o Sincronizar lo corrigen.
  }

  const approvedEdits =
    template.status === "approved"
      ? [...pruneApprovedEdits(template.approvedEdits, now), now.toISOString()]
      : pruneApprovedEdits(template.approvedEdits, now);

  return db.transaction(async (tx) => {
    const updated = await tx
      .update(schema.template)
      .set({
        category: input.category,
        // Si la cambió el propietario (no aprobada), deja de ser «la cambió Meta».
        ...(input.category !== template.category ? { previousCategory: null } : {}),
        body: input.body,
        variableBindings: bindings,
        variableExamples: examples,
        status,
        rejectionReason,
        approvedEdits,
        updatedAt: now,
      })
      .where(
        scoped(
          schema.template.organizationId,
          organizationId,
          eq(schema.template.id, templateId)
        )
      )
      .returning();
    const row = updated[0];
    if (!row) throw new TemplateError("not_found", "Plantilla no encontrada");

    let headerMediaId: string | null = current.mediaId;
    if (input.header.mode !== "keep") {
      await tx
        .delete(schema.templateMedia)
        .where(eq(schema.templateMedia.templateId, row.id));
      headerMediaId = null;
    }
    if (newImage) {
      // Id nuevo: la URL pública cambia y ningún caché sirve la imagen vieja.
      headerMediaId = newId("templateMedia");
      await tx.insert(schema.templateMedia).values({
        id: headerMediaId,
        organizationId,
        templateId: row.id,
        mime: newImage.mime,
        byteSize: newImage.bytes.byteLength,
        bytes: newImage.bytes,
      });
    }
    return { row, headerMediaId };
  });
}

/**
 * Borra la plantilla en Meta y localmente. En Meta, `name` sin `hsm_id`
 * borraría TODOS los idiomas de ese nombre: con el id remoto conocido se
 * acota al idioma de esta fila. Una plantilla que Meta ya no tiene se da
 * por borrada allá y se limpia acá igual (no queda huérfana en el CRM).
 * Con campañas ACTIVAS (borrador, en curso o pausada) el borrado se
 * rechaza con 409 antes de tocar Meta; las terminadas conservan el nombre
 * de la plantilla como historial (FK `set null` + snapshot `template_name`).
 */
export async function deleteTemplate(
  organizationId: string,
  templateId: string
): Promise<TemplateRow> {
  const db = getDb();
  const rows = await db
    .select()
    .from(schema.template)
    .where(
      scoped(
        schema.template.organizationId,
        organizationId,
        eq(schema.template.id, templateId)
      )
    )
    .limit(1);
  const template = rows[0];
  if (!template) throw new TemplateError("not_found", "Plantilla no encontrada");

  const blocking = await db
    .select({
      id: schema.campaign.id,
      name: schema.campaign.name,
      status: schema.campaign.status,
    })
    .from(schema.campaign)
    .where(
      scoped(
        schema.campaign.organizationId,
        organizationId,
        and(
          eq(schema.campaign.templateId, templateId),
          inArray(schema.campaign.status, ["draft", "running", "paused"])
        )
      )
    )
    .limit(20);
  if (blocking.length > 0) {
    throw new TemplateError(
      "in_use",
      `La plantilla la usan ${blocking.length} campaña(s) activa(s) (borrador, en curso o pausada): borrá el borrador o cancelá la campaña antes de borrarla`,
      { campaigns: blocking }
    );
  }

  const creds = await getCredentialsByOrg(organizationId);
  if (creds) {
    const params = new URLSearchParams({ name: template.name });
    if (template.waTemplateId) params.set("hsm_id", template.waTemplateId);
    try {
      await graphRequest(`${creds.wabaId}/message_templates?${params}`, {
        method: "DELETE",
        token: creds.token,
      });
    } catch (err) {
      if (!(err instanceof MetaApiError)) throw err;
      if (err.isAuthError) {
        await markReconnectRequired(organizationId);
        throw new TemplateError("reconnect_required", "El token expiró: reconecta el número");
      }
      if (err.status === 0 || err.status >= 500) {
        throw new TemplateError("meta_unavailable", "Meta no está disponible ahora");
      }
      if (!isTemplateMissingError(err)) {
        // Meta responde `(#100) Invalid parameter` (no 404) cuando el hsm_id
        // ya no existe — p. ej. plantilla borrada desde el Business Manager o
        // WABA migrada a otro portfolio. Se confirma con un GET por nombre.
        const gone = await isGoneInMeta(creds, template).catch(() => false);
        if (!gone) {
          console.warn(
            `[templates] DELETE ${template.name} falló en Meta: status=${err.status} code=${err.code} type=${err.type} ${err.message}`
          );
          throw new TemplateError("meta_error", err.message);
        }
      }
      // 404 / "no existe" / no aparece en el listado: ya no está en Meta → se
      // limpia localmente igual.
    }
  }

  await db
    .delete(schema.template)
    .where(
      scoped(
        schema.template.organizationId,
        organizationId,
        eq(schema.template.id, templateId)
      )
    );
  return template;
}

/** Meta responde 404, o 400 con "does not exist"/"not found", si ya no está. */
/**
 * ¿La plantilla ya no existe en la WABA? Verdadero si el listado por nombre no
 * trae ni su id remoto ni una entrada con el mismo nombre+idioma.
 */
async function isGoneInMeta(
  creds: { wabaId: string; token: string },
  template: { name: string; language: string; waTemplateId: string | null }
): Promise<boolean> {
  const params = new URLSearchParams({
    name: template.name,
    fields: "id,name,language",
    limit: "50",
  });
  const res = await graphRequest<{
    data?: { id?: string; name?: string; language?: string }[];
  }>(`${creds.wabaId}/message_templates?${params}`, { token: creds.token });
  return !(res.data ?? []).some(
    (t) =>
      (template.waTemplateId && t.id === template.waTemplateId) ||
      (t.name === template.name && t.language === template.language)
  );
}

function isTemplateMissingError(err: MetaApiError): boolean {
  if (err.status === 404) return true;
  return /does not exist|not exist|not found|no existe/i.test(err.message);
}

function mapMetaStatus(
  status: string | undefined
): TemplateRow["status"] | null {
  const s = (status ?? "").toUpperCase();
  if (s === "APPROVED") return "approved";
  if (s === "REJECTED") return "rejected";
  if (s === "PENDING" || s === "IN_APPEAL" || s === "PENDING_DELETION") {
    return "pending";
  }
  return null;
}

/**
 * Sincroniza estados desde Graph (`GET {waba}/message_templates`). Cubre el
 * modo agencia: los webhooks de plantillas NO siguen el override de callback,
 * así que el pull es la vía universal (DV-VC-04/DV-VC-15).
 */
type RemoteTemplate = {
  id?: string;
  name?: string;
  language?: string;
  status?: string;
  category?: string;
  previous_category?: string;
  rejected_reason?: string;
};

/** Campos que se piden: `previous_category` NO viene por defecto. */
const SYNC_FIELDS =
  "id,name,language,status,category,previous_category,rejected_reason";
/** Tope de páginas (100 por página): una WABA real no tiene miles. */
const SYNC_MAX_PAGES = 10;

async function listRemoteTemplates(
  wabaId: string,
  token: string
): Promise<RemoteTemplate[]> {
  const all: RemoteTemplate[] = [];
  let after: string | null = null;
  for (let page = 0; page < SYNC_MAX_PAGES; page += 1) {
    const qs = new URLSearchParams({ fields: SYNC_FIELDS, limit: "100" });
    if (after) qs.set("after", after);
    const data: {
      data?: RemoteTemplate[];
      paging?: { cursors?: { after?: string }; next?: string };
    } = await graphRequest(`${wabaId}/message_templates?${qs.toString()}`, {
      token,
    });
    all.push(...(data.data ?? []));
    const next = data.paging?.next ? data.paging.cursors?.after : undefined;
    if (!next) break;
    after = next;
  }
  return all;
}

/**
 * Trae de Meta el estado Y la categoría de cada plantilla. La categoría
 * importa: Meta recategoriza sola (UTILITY → MARKETING) y desde entonces la
 * cobra y la limita como marketing (fix dic-2026).
 */
export async function syncTemplates(organizationId: string): Promise<number> {
  const creds = await getCredentialsByOrg(organizationId);
  if (!creds) {
    throw new TemplateError("not_connected", "Conecta tu número de WhatsApp primero");
  }

  let remotes: RemoteTemplate[];
  try {
    remotes = await listRemoteTemplates(creds.wabaId, creds.token);
  } catch (err) {
    if (err instanceof MetaApiError) {
      if (err.isAuthError) {
        await markReconnectRequired(organizationId);
        throw new TemplateError("reconnect_required", "El token expiró: reconecta el número");
      }
      throw new TemplateError("meta_unavailable", "No se pudo consultar Meta");
    }
    throw err;
  }

  const db = getDb();
  const local = await db
    .select()
    .from(schema.template)
    .where(scoped(schema.template.organizationId, organizationId));

  let updated = 0;
  for (const remote of remotes) {
    const match = local.find(
      (t) =>
        (remote.id && t.waTemplateId === remote.id) ||
        (t.name === remote.name && t.language === remote.language)
    );
    if (!match) continue;
    const status = mapMetaStatus(remote.status);
    const statusChanged = status !== null && match.status !== status;
    const category = categoryPatch(match, remote);
    if (!statusChanged && !category) continue;
    await db
      .update(schema.template)
      .set({
        ...(statusChanged
          ? {
              status,
              rejectionReason: remote.rejected_reason ?? null,
            }
          : {}),
        ...(category ?? {}),
        waTemplateId: match.waTemplateId ?? remote.id ?? null,
        updatedAt: new Date(),
      })
      .where(eq(schema.template.id, match.id));
    updated += 1;
  }
  return updated;
}

/**
 * Evento webhook `template_category_update`: Meta cambió la categoría de una
 * plantilla. Solo se aplica el cambio HECHO (`new_category`); el aviso
 * anticipado (`correct_category`) no toca nada. Mismo ruteo multi-tenant que
 * el de estado.
 */
export async function applyTemplateCategoryEvent(
  wabaId: string | null,
  value: WebhookValue
): Promise<void> {
  if (!wabaId) return;
  const name = value.message_template_name;
  const language = value.message_template_language;
  if (!name || !language || !value.new_category) return;
  const credsList = await getCredentialsListByWabaId(wabaId);
  if (credsList.length === 0) return;
  const waTemplateId =
    value.message_template_id != null ? String(value.message_template_id) : null;

  const db = getDb();
  for (const creds of credsList) {
    const rows = await db
      .select()
      .from(schema.template)
      .where(
        and(
          eq(schema.template.organizationId, creds.organizationId),
          eq(schema.template.name, name),
          eq(schema.template.language, language)
        )
      );
    for (const row of rows) {
      // Plantilla recreada con otro id: el evento no es suyo.
      if (waTemplateId && row.waTemplateId && row.waTemplateId !== waTemplateId) {
        continue;
      }
      const patch = categoryPatch(row, {
        category: value.new_category,
        previous_category: value.previous_category,
      });
      if (!patch) continue;
      await db
        .update(schema.template)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(schema.template.id, row.id));
    }
  }
}

/** Barrido periódico: sin webhook suscripto, la categoría igual se entera. */
const TEMPLATE_SYNC_TICKER_MS = 6 * 60 * 60 * 1000;
const TEMPLATE_SYNC_FIRST_RUN_MS = 2 * 60 * 1000;

declare global {
  var __voceroTemplateSyncTicker: ReturnType<typeof setInterval> | undefined;
}

export async function syncAllTemplates(): Promise<void> {
  const db = getDb();
  const orgs = await db
    .selectDistinct({ organizationId: schema.template.organizationId })
    .from(schema.template)
    .innerJoin(
      schema.metaCredentials,
      eq(schema.metaCredentials.organizationId, schema.template.organizationId)
    )
    .where(eq(schema.metaCredentials.status, "connected"));
  for (const { organizationId } of orgs) {
    try {
      await syncTemplates(organizationId);
    } catch (err) {
      console.warn(
        `[plantillas] no se pudo sincronizar ${organizationId}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

export function startTemplateSyncTicker(): void {
  if (globalThis.__voceroTemplateSyncTicker) return;
  const run = () =>
    void syncAllTemplates().catch((err) =>
      console.warn(
        "[plantillas] barrido falló:",
        err instanceof Error ? err.message : err
      )
    );
  globalThis.__voceroTemplateSyncTicker = setInterval(run, TEMPLATE_SYNC_TICKER_MS);
  globalThis.__voceroTemplateSyncTicker.unref?.();
  setTimeout(run, TEMPLATE_SYNC_FIRST_RUN_MS).unref?.();
}

/**
 * Evento webhook `message_template_status_update` (modo directo, FR-050).
 *
 * Multi-tenant (US2): una WABA puede estar conectada por VARIAS organizaciones
 * (waba_id no es único en meta_credentials), así que el evento se aplica en
 * cada una de ellas — jamás en "una cualquiera". En Meta, (waba, name,
 * language) identifica UNA plantilla, así que las filas homónimas de esas
 * orgs refieren al mismo template remoto. El id del evento desambigua además
 * el caso de plantilla recreada: una fila local que apunta a OTRO
 * wa_template_id no se pisa (el evento no es suyo).
 */
export async function applyTemplateStatusEvent(
  wabaId: string | null,
  value: WebhookValue
): Promise<void> {
  if (!wabaId) return;
  const credsList = await getCredentialsListByWabaId(wabaId);
  if (credsList.length === 0) return;

  const status = mapMetaStatus(value.event);
  const name = value.message_template_name;
  const language = value.message_template_language;
  if (!status || !name || !language) return;
  const waTemplateId =
    value.message_template_id != null ? String(value.message_template_id) : null;

  const db = getDb();
  for (const creds of credsList) {
    await db
      .update(schema.template)
      .set({
        status,
        rejectionReason: status === "rejected" ? (value.reason ?? null) : null,
        // Backfill del id remoto cuando el evento lo trae (solo alcanza filas
        // con id nulo o igual — ver el WHERE).
        ...(waTemplateId ? { waTemplateId } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.template.organizationId, creds.organizationId),
          eq(schema.template.name, name),
          eq(schema.template.language, language),
          waTemplateId
            ? or(
                isNull(schema.template.waTemplateId),
                eq(schema.template.waTemplateId, waTemplateId)
              )
            : undefined
        )
      );
  }
}

/**
 * Objeto `template` del payload de envío (008/009): puro y unit-testeable.
 * `bodyParams` lleva un valor por variable {{n}} en orden; vacío y sin
 * imagen ⇒ resultado byte-a-byte el histórico.
 */
export function buildTemplateSendPayload(input: {
  name: string;
  language: string;
  bodyParams: readonly string[];
  headerLink: string | null;
}) {
  const components = [
    ...(input.headerLink
      ? [
          {
            type: "header",
            parameters: [
              { type: "image", image: { link: input.headerLink } },
            ],
          },
        ]
      : []),
    ...(input.bodyParams.length > 0
      ? [
          {
            type: "body",
            parameters: input.bodyParams.map((text) => ({
              type: "text",
              text,
            })),
          },
        ]
      : []),
  ];
  return {
    name: input.name,
    language: { code: input.language },
    ...(components.length > 0 ? { components } : {}),
  };
}

export type SendTemplateResult = {
  messageId: string;
  waMessageId: string;
  /** contacts[0].wa_id de la respuesta de Graph (reconciliación D3). */
  waId: string | null;
};

/**
 * Núcleo del envío de plantillas (004): recibe plantilla, credenciales y
 * las filas de conversación/contacto YA resueltas — el runner de campañas
 * las tiene precargadas y no paga N descifrados. Los guards viven ACÁ
 * (defensa en profundidad): todo camino de envío pasa por este embudo.
 */
export async function sendTemplateCore(input: {
  organizationId: string;
  template: TemplateRow;
  creds: NonNullable<Awaited<ReturnType<typeof getCredentialsByOrg>>>;
  conversation: typeof schema.conversation.$inferSelect;
  contact: typeof schema.contact.$inferSelect;
  variable?: string;
  /** 009: valores de los bindings free_text (solo plantillas con bindings). */
  freeTexts?: string[];
  /** 014: origen externo — el mensaje queda marcado con la clave de API y
   * la bandeja muestra «Enviado por API · label». */
  via?: { apiKeyId: string; label: string };
  /** 031: la persona del equipo que lo manda desde el CRM (callará al agente). */
  sentByUserId?: string | null;
}): Promise<SendTemplateResult> {
  const db = getDb();
  const { template, creds, conversation, contact } = input;

  if (template.status !== "approved") {
    throw new TemplateError("invalid", "Solo se pueden enviar plantillas aprobadas");
  }
  // Camino LEGADO (bindings null, 009): contrato intacto de la única {{1}}.
  const bindings = template.variableBindings ?? null;
  const needsVariable = bindings === null && countVariables(template.body) === 1;
  if (needsVariable && !input.variable?.trim()) {
    throw new TemplateError("invalid", "La plantilla requiere el valor de {{1}}");
  }
  if (conversation.isTest || contact.isTest) {
    // Aserción dura del sandbox (FR-031 + 004): también a nivel CONTACTO —
    // un contacto del Laboratorio jamás recibe un envío real, tenga la
    // conversación que tenga.
    throw new SendError(
      "sandbox_violation",
      "Contacto/conversación de prueba del Laboratorio: el envío real está prohibido"
    );
  }
  // 023: Instagram no tiene plantillas; un contacto de Instagram jamás
  // recibe una plantilla de WhatsApp (su «teléfono» es un sintético `ig:…`).
  if (conversation.kind === "instagram" || contact.channel === "instagram") {
    throw new SendError(
      "sandbox_violation",
      "Las plantillas son solo de WhatsApp: este contacto escribió por Instagram"
    );
  }
  if (contact.optedOutAt && !isWindowOpen(conversation.lastInboundAt)) {
    // FR-010/FR-012: el dado de baja no recibe envíos INICIADOS por la
    // empresa; responderle dentro de la ventana de servicio sigue permitido.
    throw new SendError(
      "opted_out",
      "El contacto pidió no recibir más mensajes (dado de baja)"
    );
  }
  if (creds.status === "reconnect_required") {
    throw new TemplateError("reconnect_required", "Reconecta el número");
  }

  // 008: una plantilla con imagen adjunta su encabezado en CADA envío (el
  // handle del alta solo sirvió para la revisión). Solo el id — no el blob.
  const media = await db
    .select({ id: schema.templateMedia.id })
    .from(schema.templateMedia)
    .where(eq(schema.templateMedia.templateId, template.id))
    .limit(1);
  const headerLink = media[0]
    ? `${getEnv().APP_BASE_URL}${headerMediaUrl(media[0].id)}`
    : null;

  // 009: un valor por {{n}} — legado: la única {{1}}; con bindings: cada
  // origen resuelto acá, pegado a los datos reales del destinatario.
  let bodyParams: string[];
  if (bindings === null) {
    bodyParams = needsVariable ? [input.variable!.trim()] : [];
  } else {
    let orgName = "";
    if (bindings.includes("org_name")) {
      const orgs = await db
        .select({ name: schema.organization.name })
        .from(schema.organization)
        .where(eq(schema.organization.id, input.organizationId))
        .limit(1);
      orgName = orgs[0]?.name ?? "";
    }
    const resolved = resolveVariableValues(bindings, {
      contactName: contact.name,
      contactPhone: formatPhone(contact.phone),
      orgName,
      freeTexts: input.freeTexts,
    });
    if (!resolved.ok) throw new TemplateError("invalid", resolved.error);
    bodyParams = resolved.values;
  }

  const { waMessageId, waId } = await callGraphSend(creds, {
    messaging_product: "whatsapp",
    to: normalizeRecipient(contact.phone),
    type: "template",
    template: buildTemplateSendPayload({
      name: template.name,
      language: template.language,
      bodyParams,
      headerLink,
    }),
  });

  const inserted = await db
    .insert(schema.message)
    .values({
      id: newId("message"),
      organizationId: input.organizationId,
      conversationId: conversation.id,
      waMessageId,
      direction: "out",
      type: "template",
      templateId: template.id,
      apiKeyId: input.via?.apiKeyId ?? null,
      sentByUserId: input.sentByUserId ?? null,
      sentByName: await authorName(input.sentByUserId),
      text: renderBody(template.body, bodyParams),
      status: "pending",
    })
    .returning();
  const message = inserted[0]!;

  await db
    .update(schema.conversation)
    .set({ lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(schema.conversation.id, conversation.id));

  publish(input.organizationId, {
    type: "message.new",
    data: {
      conversationId: conversation.id,
      message: serializeMessage(
        message,
        input.via ? { kind: "api", label: input.via.label } : null
      ),
    },
  });

  return { messageId: message.id, waMessageId, waId };
}

/** Resuelve plantilla + conversación + credenciales para el núcleo. */
export async function resolveTemplateSend(input: {
  organizationId: string;
  conversationId: string;
  templateId: string;
}): Promise<{
  template: TemplateRow;
  conversation: typeof schema.conversation.$inferSelect;
  contact: typeof schema.contact.$inferSelect;
  creds: NonNullable<Awaited<ReturnType<typeof getCredentialsByOrg>>>;
}> {
  const db = getDb();

  const templates = await db
    .select()
    .from(schema.template)
    .where(
      scoped(
        schema.template.organizationId,
        input.organizationId,
        eq(schema.template.id, input.templateId)
      )
    )
    .limit(1);
  const template = templates[0];
  if (!template) throw new TemplateError("not_found", "Plantilla no encontrada");

  const rows = await db
    .select({ conversation: schema.conversation, contact: schema.contact })
    .from(schema.conversation)
    .innerJoin(
      schema.contact,
      eq(schema.conversation.contactId, schema.contact.id)
    )
    .where(
      scoped(
        schema.conversation.organizationId,
        input.organizationId,
        eq(schema.conversation.id, input.conversationId)
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw new TemplateError("not_found", "Conversación no encontrada");

  const creds = await getCredentialsByOrg(input.organizationId);
  if (!creds) throw new TemplateError("not_connected", "Sin número conectado");

  return { template, conversation: row.conversation, contact: row.contact, creds };
}

/**
 * Envía una plantilla APROBADA a una conversación existente (ventana
 * cerrada, FR-051). Con la ventana cerrada el envío es "iniciado por la
 * empresa": consume cupo (FR-015, con reserva y compensación) — dentro de
 * ventana no. Lanza QuotaError con el cupo agotado.
 */
export async function sendTemplate(input: {
  organizationId: string;
  conversationId: string;
  templateId: string;
  variable?: string;
  freeTexts?: string[];
  /** 031: la persona del equipo que lo manda desde el CRM (callará al agente). */
  sentByUserId?: string | null;
}): Promise<{ messageId: string }> {
  const resolved = await resolveTemplateSend(input);

  const windowOpen = isWindowOpen(resolved.conversation.lastInboundAt);
  // El guard de baja va ANTES de la reserva de cupo: al operador hay que
  // decirle el motivo real (409 opted_out), no un 429 accidental.
  if (resolved.contact.optedOutAt && !windowOpen) {
    throw new SendError(
      "opted_out",
      "El contacto pidió no recibir más mensajes (dado de baja)"
    );
  }
  let reservationId: string | null = null;
  if (!windowOpen) {
    ({ reservationId } = await reserveQuota(
      input.organizationId,
      resolved.contact.id
    ));
  }

  try {
    const result = await sendTemplateCore({
      organizationId: input.organizationId,
      template: resolved.template,
      creds: resolved.creds,
      conversation: resolved.conversation,
      contact: resolved.contact,
      variable: input.variable,
      freeTexts: input.freeTexts,
      sentByUserId: input.sentByUserId ?? null,
    });
    return { messageId: result.messageId };
  } catch (err) {
    if (reservationId) await releaseQuota(reservationId);
    throw err;
  }
}
