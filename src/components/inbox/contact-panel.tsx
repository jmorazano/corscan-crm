"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, ChevronLeft, ChevronRight, Sparkles, UserPlus, UserRound } from "lucide-react";
import type { ConversationDto, StageDto } from "@/lib/types";
import { cn, formatPhone } from "@/lib/utils";
import { presenceHint, TEAM_SILENCE_DEFAULT_MS } from "@/lib/agent-presence";
import { ChannelIcon } from "@/components/channel-icon";
import { contactHandle } from "@/lib/instagram/messaging";
import {
  nameEditFrom,
  nameEditedLabel,
  nameLooksLikePhone,
  type NameEdit,
} from "@/lib/contact-name-edit";
import { ContactAvatar } from "@/components/avatar";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { TagEditor } from "@/components/tags/tag-editor";
import { useTagFacets, type TagFacet } from "@/components/tags/use-tag-facets";

/** 031: qué falta para que la IA vuelva, en una línea. */
function resumeLabel(
  hint: NonNullable<ReturnType<typeof presenceHint>>
): string {
  if (hint.kind === "needs_person") {
    return `La IA vuelve sola ${hint.minutes} min después de que alguien del equipo responda.`;
  }
  if (hint.kind === "next_message") return "vuelve a responder cuando el cliente escriba";
  const time = hint.at.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: false });
  const sameDay = hint.at.toDateString() === new Date().toDateString();
  // 036: al vencer retoma sola si el cliente quedó esperando respuesta.
  return `retoma a las ${time}${sameDay ? "" : " de mañana"} si el cliente quedó esperando`;
}

/**
 * 035: enlace del anuncio solo si es https (la ingesta ya lo filtró; esto es
 * el cinturón del lado de la UI: nada de `javascript:` en un href).
 */
function adLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

const HANDOFF_LABELS: Record<string, string> = {
  cliente: "El cliente pidió un humano",
  modelo: "El agente decidió escalar",
  error: "Error del proveedor de IA",
  ventana: "Ventana de 24h cerrada",
  visita: "Pidió coordinar una visita",
};

export function ContactPanel({
  conversation,
  refreshKey = 0,
  conversationFacets = [],
  onPatchConversation,
  onDelete,
  onClose,
  onContactRenamed,
  lastTeamAt = null,
}: {
  conversation: ConversationDto;
  /** 031: último mensaje del equipo en el hilo (para decir cuándo vuelve la IA). */
  lastTeamAt?: string | null;
  /** Aumenta con cada evento SSE relevante: dispara un refetch en vivo. */
  refreshKey?: number;
  /** Catálogo de etiquetas de conversación (sugerencias del editor). */
  conversationFacets?: TagFacet[];
  onPatchConversation: (patch: {
    aiEnabled?: boolean;
    reactivate?: boolean;
    tags?: string[];
  }) => Promise<void>;
  /** Borra la conversación o el contacto entero; null = éxito. */
  onDelete: (target: "conversation" | "contact") => Promise<string | null>;
  onClose: () => void;
  /** Se llama tras agendar (renombrar) el contacto, para refrescar lista y encabezado. */
  onContactRenamed?: () => void;
}) {
  const [naming, setNaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [nameEdit, setNameEdit] = useState<NameEdit | null>(null);
  const [notesLoaded, setNotesLoaded] = useState(false);
  const [savingNotes, setSavingNotes] = useState(false);
  const [stages, setStages] = useState<StageDto[]>([]);
  const [currentStageId, setCurrentStageId] = useState<string | null>(null);
  const [leadId, setLeadId] = useState<string | null>(null);
  // Estado global del agente: sin esto, el toggle "Respondiendo" mentiría
  // cuando el agente aún no se ha configurado/encendido.
  const [agentEnabled, setAgentEnabled] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(false);
  // 031: ventana del equipo de la empresa (cuánto se calla la IA).
  const [teamSilenceMs, setTeamSilenceMs] = useState(TEAM_SILENCE_DEFAULT_MS);
  // Confirmación en dos pasos del borrado (mismo patrón que Ajustes → Datos).
  const [confirmDelete, setConfirmDelete] = useState<
    "conversation" | "contact" | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Etiquetas (006): las de la conversación (optimistas sobre el DTO) y las
  // del contacto (segmento de campañas), editables por separado.
  const [convTags, setConvTags] = useState<string[]>(conversation.tags);
  const [contactTags, setContactTags] = useState<string[]>([]);
  const [contactFacetsRev, setContactFacetsRev] = useState(0);
  const { facets: contactFacets } = useTagFacets("contacts", contactFacetsRev);

  const contactId = conversation.contact.id;
  const conversationTagsKey = conversation.tags.join(",");
  useEffect(() => {
    setConvTags(conversation.tags);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- la clave resume el array
  }, [conversation.id, conversationTagsKey]);

  // Cambiar de conversación descarta cualquier confirmación pendiente.
  useEffect(() => {
    setConfirmDelete(null);
    setDeleteError(null);
    setNaming(false);
    setNameError(null);
  }, [conversation.id]);

  function openNaming() {
    setNameDraft(
      nameLooksLikePhone(conversation.contact.name, conversation.contact.phone)
        ? ""
        : conversation.contact.name
    );
    setNameError(null);
    setNaming(true);
  }

  async function saveName() {
    setSavingName(true);
    setNameError(null);
    const res = await fetch(`/api/contacts/${contactId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: nameDraft.trim() }),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    setSavingName(false);
    if (!res?.ok) {
      setNameError(data?.error?.message ?? "No se pudo agendar el contacto; reintentá.");
      return;
    }
    setNameEdit(nameEditFrom(data?.contact));
    setNaming(false);
    onContactRenamed?.();
  }

  const nameSaveDisabled =
    !nameDraft.trim() || nameDraft.trim() === conversation.contact.name || savingName;

  async function runDelete(target: "conversation" | "contact") {
    setDeleting(true);
    setDeleteError(null);
    const err = await onDelete(target);
    setDeleting(false);
    setConfirmDelete(null);
    if (err) setDeleteError(err);
  }

  const agentReady = aiConfigured && agentEnabled;
  const aiActive =
    agentReady && conversation.aiEnabled && !conversation.handoffAt;
  // 031: qué tiene que pasar para que la IA vuelva (el equipo escribiendo
  // vence solo; la atención humana espera a que alguien responda; el switch
  // apagado lo prende una persona).
  const hint = agentReady
    ? presenceHint({
        aiEnabled: conversation.aiEnabled,
        handoffAt: conversation.handoffAt ? new Date(conversation.handoffAt) : null,
        lastTeamAt: lastTeamAt ? new Date(lastTeamAt) : null,
        windowMs: teamSilenceMs,
      })
    : null;
  const resumeHint = hint ? resumeLabel(hint) : null;

  // Carga inicial (incluye notas): se re-ejecuta al cambiar de contacto.
  const refetch = useCallback(async () => {
    const [detail, stagesRes, agentRes] = await Promise.all([
      fetch(`/api/contacts/${contactId}`).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/pipeline/stages").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/agent/profile").then((r) => (r.ok ? r.json() : null)),
    ]).catch(() => [null, null, null]);
    if (detail) {
      setNameEdit(nameEditFrom(detail.contact));
      setNotes(detail.contact?.notes ?? "");
      setContactTags(detail.contact?.tags ?? []);
      setCurrentStageId(detail.stage?.id ?? null);
      setLeadId(detail.lead?.id ?? null);
    }
    if (stagesRes) setStages(stagesRes.stages);
    setAgentEnabled(Boolean(agentRes?.profile?.enabled));
    setAiConfigured(Boolean(agentRes?.aiConfigured));
    if (typeof agentRes?.effectiveTeamSilenceMs === "number") {
      setTeamSilenceMs(agentRes.effectiveTeamSilenceMs);
    }
    setNotesLoaded(true);
  }, [contactId]);

  // Refetch en vivo (etapa/lead + estado del agente) SIN tocar las notas, para
  // no pisar lo que el operador esté escribiendo. Lo dispara el SSE.
  const refreshLive = useCallback(async () => {
    const [detail, agentRes] = await Promise.all([
      fetch(`/api/contacts/${contactId}`).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/agent/profile").then((r) => (r.ok ? r.json() : null)),
    ]).catch(() => [null, null]);
    if (detail) {
      setCurrentStageId(detail.stage?.id ?? null);
      setLeadId(detail.lead?.id ?? null);
      setContactTags(detail.contact?.tags ?? []);
      setNameEdit(nameEditFrom(detail.contact));
    }
    if (agentRes) {
      setAgentEnabled(Boolean(agentRes.profile?.enabled));
      setAiConfigured(Boolean(agentRes.aiConfigured));
      if (typeof agentRes.effectiveTeamSilenceMs === "number") {
        setTeamSilenceMs(agentRes.effectiveTeamSilenceMs);
      }
    }
  }, [contactId]);

  useEffect(() => {
    setNotesLoaded(false);
    void refetch();
  }, [refetch]);

  useEffect(() => {
    if (!notesLoaded) return; // la carga inicial ya trae el estado fresco
    void refreshLive();
  }, [refreshKey, notesLoaded, refreshLive]);

  async function moveToStage(stageId: string) {
    if (!leadId || stageId === currentStageId) return;
    setCurrentStageId(stageId); // optimista
    await fetch(`/api/pipeline/leads/${leadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stageId, position: 0 }),
    }).catch(() => null);
    void refreshLive();
  }

  function saveConversationTags(next: string[]) {
    setConvTags(next); // optimista; el refetch de la lista confirma
    void onPatchConversation({ tags: next });
  }

  async function saveContactTags(next: string[]) {
    setContactTags(next);
    await fetch(`/api/contacts/${contactId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: next }),
    }).catch(() => null);
    setContactFacetsRev((v) => v + 1);
  }

  async function saveNotes() {
    setSavingNotes(true);
    await fetch(`/api/contacts/${contactId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notes }),
    }).catch(() => null);
    setSavingNotes(false);
  }

  const currentIndex = stages.findIndex((s) => s.id === currentStageId);
  const originLink = adLink(conversation.igOrigin?.sourceUrl);

  return (
    <div className="flex h-full flex-col">
      <header className="sticky top-0 flex items-center gap-2 border-b bg-background px-2 py-2 md:justify-between md:px-4 md:py-3">
        {/* 012: en móvil la ficha es una pantalla; se vuelve con «←». */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Volver al chat"
          data-testid="details-back"
          className="flex h-10 w-10 items-center justify-center rounded-full text-text-2 hover:bg-accent md:hidden"
        >
          <ChevronLeft className="h-6 w-6" strokeWidth={1.8} />
        </button>
        <h3 className="text-[13px] font-[650] uppercase tracking-wide text-text-2">
          Detalles
        </h3>
        <button
          onClick={onClose}
          aria-label="Ocultar panel"
          className="hidden rounded p-1 text-text-3 hover:bg-accent hover:text-foreground md:block"
        >
          <ChevronRight className="h-4 w-4" strokeWidth={1.7} />
        </button>
      </header>

      <div className="flex-1 overflow-y-auto">
        {/* Contacto */}
        <section className="border-b p-4">
          <div className="flex items-center gap-3">
            <ContactAvatar
              name={conversation.contact.name}
              seed={conversation.contact.id}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-[650]">
                {conversation.contact.name}
              </p>
              <p className="flex items-center gap-1 text-xs text-text-3">
                {conversation.kind === "instagram" && (
                  <ChannelIcon channel="instagram" className="h-3 w-3" />
                )}
                {conversation.kind === "instagram"
                  ? contactHandle(conversation.contact)
                  : formatPhone(conversation.contact.phone)}
              </p>
              {nameEdit && (
                <p className="text-xs text-text-3" data-testid="contact-name-edited">
                  {nameEditedLabel(nameEdit)}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={openNaming}
              disabled={!notesLoaded}
              aria-label="Agendar contacto"
              title="Agendar contacto"
              data-testid="contact-agendar"
              className="ml-auto shrink-0 rounded p-1.5 text-text-3 hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <UserPlus className="h-4 w-4" strokeWidth={1.7} />
            </button>
          </div>

          {/* 030: datos que dio en el chat y de dónde llegó. */}
          {(conversation.contact.email ||
            conversation.contact.contactPhone ||
            conversation.igOrigin) && (
            <dl className="mt-3 space-y-1 text-xs" data-testid="contact-extra">
              {conversation.igOrigin && (
                <div className="flex gap-1.5">
                  <dt className="shrink-0 text-text-3">Origen:</dt>
                  <dd className="min-w-0 break-words text-text-2" data-testid="contact-origin">
                    {conversation.igOrigin.label}
                    {/* 035: el anuncio Click-to-WhatsApp, si Meta mandó su enlace. */}
                    {originLink && (
                      <>
                        {" · "}
                        <a
                          href={originLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="whitespace-nowrap text-brand-text underline-offset-2 hover:underline"
                          data-testid="contact-origin-link"
                        >
                          Ver anuncio
                        </a>
                      </>
                    )}
                  </dd>
                </div>
              )}
              {/* 056: el ID distingue dos anuncios con el mismo título. */}
              {conversation.igOrigin?.kind === "ad" && conversation.igOrigin.ref && (
                <div className="flex gap-1.5">
                  <dt className="shrink-0 text-text-3">
                    {conversation.igOrigin.sourceType === "post" ? "ID de la publicación:" : "ID del anuncio:"}
                  </dt>
                  <dd className="min-w-0 select-all break-all text-text-2" data-testid="contact-origin-ad-id">
                    {conversation.igOrigin.ref}
                  </dd>
                </div>
              )}
              {conversation.contact.email && (
                <div className="flex gap-1.5">
                  <dt className="shrink-0 text-text-3">Email:</dt>
                  <dd className="min-w-0 break-all">
                    <a href={`mailto:${conversation.contact.email}`} className="text-brand-text underline-offset-2 hover:underline" data-testid="contact-email">
                      {conversation.contact.email}
                    </a>
                  </dd>
                </div>
              )}
              {conversation.contact.contactPhone && (
                <div className="flex gap-1.5">
                  <dt className="shrink-0 text-text-3">Teléfono:</dt>
                  <dd className="min-w-0" data-testid="contact-phone">
                    {formatPhone(conversation.contact.contactPhone)}
                  </dd>
                </div>
              )}
            </dl>
          )}

          {conversation.handoffAt && (
            <div className="mt-3 rounded-md border border-[#ece2cf] bg-[#faf7f0] p-3">
              <p className="flex items-center gap-1.5 text-[13px] font-medium text-[#8a6d3b]">
                <UserRound className="h-4 w-4" strokeWidth={1.7} /> Atención humana
              </p>
              <p className="mt-1 text-xs text-[#8a6d3b]/80">
                {HANDOFF_LABELS[conversation.handoffReason ?? ""] ??
                  "La IA está en pausa en esta conversación."}
              </p>
              {resumeHint && (
                <p className="mt-1 text-xs text-[#8a6d3b]/80" data-testid="handoff-resume-hint">
                  {resumeHint.charAt(0).toUpperCase() + resumeHint.slice(1)}
                </p>
              )}
              <Button
                size="sm"
                variant="outline"
                className="mt-2 w-full"
                disabled={!agentReady}
                onClick={() => void onPatchConversation({ reactivate: true })}
              >
                Reactivar IA
              </Button>
            </div>
          )}

          <div className="mt-3 rounded-md border bg-secondary/50 px-3 py-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[13px] font-medium">IA en esta conversación</p>
                <p className="text-[11px] text-text-3" data-testid="ai-switch-status">
                  {!agentReady
                    ? "Agente sin activar"
                    : !conversation.aiEnabled
                      ? "En pausa · no responde hasta que la prendas"
                      : conversation.handoffAt
                        ? "En pausa · atención humana"
                        : resumeHint
                          ? `El equipo está atendiendo · ${resumeHint}`
                          : "Respondiendo"}
                </p>
              </div>
              <Switch
                size="sm"
                checked={aiActive}
                aria-label="IA en esta conversación"
                disabled={!agentReady}
                onClick={() => {
                  if (!agentReady) return;
                  void onPatchConversation({
                    aiEnabled: !conversation.aiEnabled,
                  });
                }}
              />
            </div>

            {!agentReady && (
              <div className="mt-2.5 flex items-start gap-2 rounded-md border border-[#ece2cf] bg-[#faf7f0] p-2.5">
                <Sparkles
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8a6d3b]"
                  strokeWidth={1.7}
                />
                <p className="text-[11px] leading-relaxed text-[#8a6d3b]">
                  {aiConfigured
                    ? "La IA todavía no responde por su cuenta. Configura lo básico del agente y enciéndelo."
                    : "Tu empresa no tiene IA configurada: pega el token de tu proveedor para que el agente pueda responder."}
                  <Link
                    href={aiConfigured ? "/agent" : "/settings/ai"}
                    className="ml-1 whitespace-nowrap font-medium text-brand-text underline underline-offset-2 hover:text-brand"
                  >
                    {aiConfigured ? "Configurar agente →" : "Configurar IA →"}
                  </Link>
                </p>
              </div>
            )}
          </div>
        </section>

        {/* Etiquetas (006) */}
        <section className="border-b p-4" data-testid="panel-tags">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-text-3">
            Etiquetas de la conversación
          </p>
          <TagEditor
            tags={convTags}
            suggestions={conversationFacets}
            onChange={saveConversationTags}
            ariaLabel="Etiquetas de la conversación"
            placeholder="Ej. urgente, esperando-pago…"
          />
          <p className="mb-2 mt-4 text-[11px] font-semibold uppercase tracking-wide text-text-3">
            Etiquetas del contacto
          </p>
          <TagEditor
            tags={contactTags}
            suggestions={contactFacets}
            onChange={(next) => void saveContactTags(next)}
            disabled={!notesLoaded}
            ariaLabel="Etiquetas del contacto"
            placeholder="Segmento para campañas…"
          />
        </section>

        {/* Stepper de etapa */}
        {stages.length > 0 && leadId && (
          <section className="border-b p-4">
            <p className="mb-3 text-[11px] font-semibold uppercase tracking-wide text-text-3">
              Etapa del pipeline
            </p>
            <ol>
              {stages.map((s, i) => {
                const done = currentIndex >= 0 && i < currentIndex;
                const current = s.id === currentStageId;
                return (
                  <li key={s.id} className="relative flex gap-3 pb-4 last:pb-0">
                    {i < stages.length - 1 && (
                      <span
                        className={cn(
                          "absolute left-[7px] top-4 h-full w-px",
                          done ? "bg-brand" : "bg-border-strong"
                        )}
                      />
                    )}
                    <button
                      onClick={() => void moveToStage(s.id)}
                      aria-label={`Mover a ${s.name}`}
                      className={cn(
                        "relative z-10 mt-0.5 flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full transition-colors",
                        done && "bg-brand text-white",
                        current && "bg-brand ring-4 ring-brand-soft",
                        !done && !current && "border border-border-strong bg-background hover:border-brand"
                      )}
                    >
                      {done && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                    </button>
                    <button
                      onClick={() => void moveToStage(s.id)}
                      className={cn(
                        "text-left text-[13px]",
                        current ? "font-[650] text-brand-text" : "text-text-2 hover:text-foreground"
                      )}
                    >
                      {s.name}
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>
        )}

        {/* Notas */}
        <section className="p-4">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-text-3">
            Notas
          </p>
          <Textarea
            rows={5}
            placeholder="Notas internas sobre este contacto…"
            value={notes}
            disabled={!notesLoaded}
            onChange={(e) => setNotes(e.target.value)}
          />
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            disabled={savingNotes || !notesLoaded}
            onClick={() => void saveNotes()}
          >
            {savingNotes ? "Guardando…" : "Guardar notas"}
          </Button>
        </section>

        {/* Borrado — solo afecta al CRM, WhatsApp no se entera */}
        <section className="border-t p-4">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-text-3">
            Borrar datos
          </p>
          <p className="mb-3 text-[11px] leading-relaxed text-text-3">
            {conversation.kind === "instagram"
              ? "Borra del CRM; los mensajes en Instagram del cliente no cambian. No se puede deshacer."
              : "Borra del CRM; los chats en WhatsApp del cliente no cambian. No se puede deshacer."}
          </p>
          {deleteError && (
            <p className="mb-2 text-xs text-destructive">{deleteError}</p>
          )}
          <div className="flex flex-col gap-2">
            {confirmDelete === "conversation" ? (
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="destructive"
                  className="flex-1"
                  disabled={deleting}
                  onClick={() => void runDelete("conversation")}
                >
                  {deleting ? "Borrando…" : "Sí, borrar conversación"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={deleting}
                  onClick={() => setConfirmDelete(null)}
                >
                  Cancelar
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={deleting}
                onClick={() => setConfirmDelete("conversation")}
              >
                Eliminar conversación
              </Button>
            )}
            {confirmDelete === "contact" ? (
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="destructive"
                  className="flex-1"
                  disabled={deleting}
                  onClick={() => void runDelete("contact")}
                >
                  {deleting ? "Borrando…" : "Sí, borrar contacto y chats"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={deleting}
                  onClick={() => setConfirmDelete(null)}
                >
                  Cancelar
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={deleting}
                className="text-destructive hover:text-destructive"
                onClick={() => setConfirmDelete("contact")}
              >
                Eliminar contacto y sus conversaciones
              </Button>
            )}
          </div>
        </section>
      </div>

      <Dialog
        open={naming}
        onClose={() => !savingName && setNaming(false)}
        title="Agendar contacto"
        description="Queda guardado en el CRM; ni la IA ni la agenda del celular lo cambian."
        size="sm"
        testId="agendar-dialog"
        footer={
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={savingName}
              onClick={() => setNaming(false)}
            >
              Cancelar
            </Button>
            <Button
              type="submit"
              form="agendar-form"
              disabled={nameSaveDisabled}
            >
              {savingName ? "Guardando…" : "Guardar"}
            </Button>
          </>
        }
      >
        <form
          id="agendar-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!nameSaveDisabled) void saveName();
          }}
        >
          <label htmlFor="agendar-name" className="mb-1.5 block text-sm font-medium">
            Nombre
          </label>
          <Input
            id="agendar-name"
            data-autofocus
            maxLength={120}
            placeholder="Ej. Alfredo Pérez"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
          />
          {nameError && <p className="mt-3 text-xs text-destructive">{nameError}</p>}
        </form>
      </Dialog>
    </div>
  );
}
