"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Plus, Sparkles, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { FollowUpSection } from "@/components/agent/follow-up-section";
import { AgentScopeSection, EnableAgentDialog } from "@/components/agent/agent-scope-section";
import type { AgentScopeSummary } from "@/lib/agent-scope";
import {
  INSTRUCTIONS_EXTENDED_MAX,
  instructionsLimit,
  PROFILE_LIMITS,
} from "@/lib/agent-profile-limits";
import { PAYMENT_RECEIPT_TAG } from "@/lib/payment-receipt-tag";
import { visibleLength } from "@/lib/text-length";
import {
  REPLY_DELAY_MAX_MS,
  replyDelayMsToSeconds,
  replyDelaySecondsToMs,
} from "@/lib/agent-timing";
import {
  TEAM_SILENCE_DEFAULT_MS,
  TEAM_SILENCE_MAX_MS,
  TEAM_SILENCE_MIN_MS,
  teamSilenceMinutesToMs,
  teamSilenceMsToMinutes,
} from "@/lib/agent-presence";

type Profile = {
  enabled: boolean;
  name: string;
  tone: string | null;
  instructions: string | null;
  escalationRules: string | null;
  greeting: string | null;
  /** 022: espera antes de responder (ms); null = default de instancia. */
  replyDelayMs: number | null;
  /** 025: el WhatsApp es también el número personal del dueño. */
  sharedPersonalNumber: boolean;
  /** 039 */
  readVideos: boolean;
  /** 049 */
  tagPaymentReceipts: boolean;
  /** 050: instrucciones de hasta 30.000 caracteres en vez de 15.000. */
  extendedInstructions: boolean;
  /** 055: los contactos se agendan solos; apagado, quedan con su número. */
  autoSaveContactNames: boolean;
  /** 031: cuánto se calla el agente cuando el equipo escribe (ms); null = 10 min. */
  teamSilenceMs: number | null;
};

type KbEntry = {
  id: string;
  kind: "qa" | "block";
  question: string | null;
  answer: string | null;
  content: string | null;
  /** 015: origen de la entrada (chip «desde el chat» / «del Laboratorio»). */
  source?: "manual" | "lab" | "trainer" | "assistant";
};

export function AgentClient() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [defaultReplyDelayMs, setDefaultReplyDelayMs] = useState(20000);
  const [aiConfigured, setAiConfigured] = useState(true);
  const [entries, setEntries] = useState<KbEntry[]>([]);
  const [kbSize, setKbSize] = useState<{ chars: number; warnAt: number; warning: boolean } | null>(null);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [scope, setScope] = useState<AgentScopeSummary | null>(null);
  const [enableOpen, setEnableOpen] = useState(false);

  const refetch = useCallback(async () => {
    const [p, kb, size, sc] = await Promise.all([
      fetch("/api/agent/profile").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/kb").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/kb/size").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/agent/scope").then((r) => (r.ok ? r.json() : null)),
    ]).catch(() => [null, null, null, null]);
    if (sc?.summary) setScope(sc.summary);
    if (p) {
      setProfile(p.profile);
      setAiConfigured(p.aiConfigured);
      if (typeof p.defaultReplyDelayMs === "number") setDefaultReplyDelayMs(p.defaultReplyDelayMs);
    }
    if (kb) setEntries(kb.entries);
    if (size) setKbSize(size);
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  if (!profile) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Cargando…
      </div>
    );
  }

  async function saveProfile(patch: Partial<Profile>): Promise<boolean> {
    const res = await fetch("/api/agent/profile", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => null);
    // Sin refetch: el formulario conserva lo que escribió la persona.
    if (!res?.ok) {
      // 422 = una regla del perfil (p. ej. el tope de instrucciones de 050):
      // el servidor ya lo explica en criollo.
      const body = res?.status === 422 ? await res.json().catch(() => null) : null;
      setSaveError(
        typeof body?.error?.message === "string"
          ? body.error.message
          : "No se guardó: revisá los topes de cada campo."
      );
      return false;
    }
    setSaveError(null);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
    void refetch();
    return true;
  }

  return (
    <div className="h-full overflow-y-auto">
      <header className="flex items-center justify-between border-b px-4 py-3 md:px-6 md:py-4">
        <h2 className="font-semibold">Agente de IA</h2>
        <div className="flex items-center gap-3">
          {saved && <span className="text-xs text-primary">Guardado ✓</span>}
          {saveError && (
            <span className="max-w-xs text-right text-xs text-destructive" data-testid="profile-save-error">
              {saveError}
            </span>
          )}
          <span className="text-sm text-muted-foreground">
            {profile.enabled ? "Encendido" : "Apagado"}
          </span>
          <Switch
            checked={profile.enabled}
            aria-label="Agente encendido"
            disabled={!aiConfigured}
            onClick={() => {
              // Al prender: elegir en qué conversaciones responde (modo de
              // prueba). Sin el conteo, como siempre.
              if (!profile.enabled && scope) setEnableOpen(true);
              else void saveProfile({ enabled: !profile.enabled });
            }}
            data-testid="agent-enabled-switch"
          />
        </div>
      </header>
      {enableOpen && scope && (
        <EnableAgentDialog
          open
          summary={scope}
          onClose={() => setEnableOpen(false)}
          enableWithProfile={() => saveProfile({ enabled: true })}
          onDone={() => {
            setEnableOpen(false);
            setSaved(true);
            setTimeout(() => setSaved(false), 2000);
            void refetch();
          }}
        />
      )}

      {!aiConfigured && (
        <div className="mx-4 mt-4 rounded-lg border border-brand-soft bg-brand-tint p-4 text-center md:mx-6 md:mt-6 md:p-6">
          <Sparkles className="mx-auto mb-2 h-8 w-8 text-primary" />
          <p className="font-medium">Configura la IA de tu empresa para activar el agente</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            Pega el token de tu proveedor en{" "}
            <Link
              href="/settings/ai"
              className="font-medium text-brand-text underline underline-offset-2 hover:text-brand"
            >
              Ajustes → Inteligencia artificial
            </Link>
            . Mientras tanto puedes dejar listo el comportamiento y el
            conocimiento aquí abajo.
          </p>
        </div>
      )}

      <div className="grid gap-6 p-4 md:p-6 lg:grid-cols-2">
        <div className="space-y-6">
          {scope && <AgentScopeSection summary={scope} onChanged={() => void refetch()} />}
          <ProfileSection profile={profile} onSave={saveProfile} />
          <DelaySection
            replyDelayMs={profile.replyDelayMs}
            defaultMs={defaultReplyDelayMs}
            onSave={saveProfile}
          />
          <TeamSilenceSection teamSilenceMs={profile.teamSilenceMs} onSave={saveProfile} />
          <PersonalNumberSection
            enabled={profile.sharedPersonalNumber}
            onSave={saveProfile}
          />
          <AutoNamesSection enabled={profile.autoSaveContactNames} onSave={saveProfile} />
          <VideoReadingSection enabled={profile.readVideos} onSave={saveProfile} />
          <ReceiptTagSection enabled={profile.tagPaymentReceipts} onSave={saveProfile} />
          <FollowUpSection />
        </div>
        <KbSection entries={entries} kbSize={kbSize} onChanged={() => void refetch()} />
      </div>
    </div>
  );
}

function ProfileSection({
  profile,
  onSave,
}: {
  profile: Profile;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  const [form, setForm] = useState(profile);
  // Al llegar un perfil nuevo (se guardó algo en cualquier tarjeta) se
  // conserva lo que la persona escribió y todavía no guardó: prender
  // «Instrucciones extendidas» (050) para que entre el texto recién pegado no
  // puede borrarlo.
  const synced = useRef(profile);
  useEffect(() => {
    const prev = synced.current;
    synced.current = profile;
    setForm((f) => {
      const next = { ...profile };
      for (const k of TEXT_FIELDS) {
        if ((f[k] ?? "") !== (prev[k] ?? "")) Object.assign(next, { [k]: f[k] });
      }
      return next;
    });
  }, [profile]);
  const instructionsMax = instructionsLimit(profile.extendedInstructions);
  const savedInstructionsLength = visibleLength(profile.instructions ?? "");
  // Apagar no recorta el texto de nadie: primero hay que acortarlo.
  const cannotTurnOff =
    profile.extendedInstructions && savedInstructionsLength > PROFILE_LIMITS.instructions;
  const overLimit =
    visibleLength(form.name) > PROFILE_LIMITS.name ||
    visibleLength(form.tone ?? "") > PROFILE_LIMITS.tone ||
    visibleLength(form.instructions ?? "") > instructionsMax ||
    visibleLength(form.escalationRules ?? "") > PROFILE_LIMITS.escalationRules ||
    visibleLength(form.greeting ?? "") > PROFILE_LIMITS.greeting;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Comportamiento</CardTitle>
        <CardDescription>
          Cómo se presenta y actúa el agente al responder a tus clientes.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="agent-name">Nombre del agente</Label>
          <Input
            id="agent-name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="agent-tone">Tono</Label>
          <Input
            id="agent-tone"
            placeholder="p. ej. cercano y directo, con usted"
            value={form.tone ?? ""}
            onChange={(e) => setForm({ ...form, tone: e.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="agent-instructions">Instrucciones</Label>
          <Textarea
            id="agent-instructions"
            rows={5}
            placeholder="Qué debe y no debe hacer el agente…"
            value={form.instructions ?? ""}
            onChange={(e) => setForm({ ...form, instructions: e.target.value })}
          />
          <CharCount id="agent-instructions-count" value={form.instructions} max={instructionsMax} />
          <div className="rounded-md border p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium">Instrucciones extendidas</p>
                <p className="text-xs text-muted-foreground">
                  Sube el tope de {fmt(PROFILE_LIMITS.instructions)} a{" "}
                  {fmt(INSTRUCTIONS_EXTENDED_MAX)} caracteres.
                </p>
              </div>
              <Switch
                checked={profile.extendedInstructions}
                aria-label="Instrucciones extendidas"
                data-testid="extended-instructions-switch"
                disabled={cannotTurnOff}
                onClick={() => void onSave({ extendedInstructions: !profile.extendedInstructions })}
                className="mt-0.5"
              />
            </div>
            <p className="mt-2 text-xs text-muted-foreground" data-testid="extended-instructions-hint">
              El agente lee las instrucciones completas en cada respuesta: un
              texto más largo gasta <strong>más tokens por mensaje</strong> y
              hace que le cueste más seguir cada regla. Lo que son datos del
              negocio conviene cargarlo en Conocimiento.
            </p>
            <p className="mt-2 text-xs font-medium" data-testid="extended-instructions-state">
              {!profile.extendedInstructions
                ? `Desactivado: hasta ${fmt(PROFILE_LIMITS.instructions)} caracteres.`
                : cannotTurnOff
                  ? `Activado. Para desactivarlo, primero acortá las instrucciones guardadas a ${fmt(PROFILE_LIMITS.instructions)} caracteres o menos (hoy tienen ${fmt(savedInstructionsLength)}).`
                  : `Activado: hasta ${fmt(INSTRUCTIONS_EXTENDED_MAX)} caracteres.`}
            </p>
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="agent-escalation">Reglas de escalado</Label>
          <Textarea
            id="agent-escalation"
            rows={3}
            placeholder="Cuándo pasar la conversación a un humano…"
            value={form.escalationRules ?? ""}
            onChange={(e) => setForm({ ...form, escalationRules: e.target.value })}
          />
          <CharCount id="agent-escalation-count" value={form.escalationRules} max={PROFILE_LIMITS.escalationRules} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="agent-greeting">Saludo</Label>
          <Input
            id="agent-greeting"
            placeholder="Saludo para conversaciones nuevas"
            value={form.greeting ?? ""}
            onChange={(e) => setForm({ ...form, greeting: e.target.value })}
          />
        </div>
        <Button disabled={overLimit} onClick={() => void onSave(form)}>
          Guardar comportamiento
        </Button>
      </CardContent>
    </Card>
  );
}

/** Campos de texto del formulario de comportamiento (los que se pueden estar editando). */
const TEXT_FIELDS = ["name", "tone", "instructions", "escalationRules", "greeting"] as const;

const fmt = (n: number) => n.toLocaleString("es-AR");

/** «7.990 / 15.000», en caracteres visibles (un emoji = 1, como cuenta el servidor). */
function CharCount({ id, value, max }: { id: string; value: string | null; max: number }) {
  const n = visibleLength(value ?? "");
  return (
    <p
      data-testid={id}
      className={`text-right text-xs ${n > max ? "text-destructive" : "text-muted-foreground"}`}
    >
      {fmt(n)} / {fmt(max)}
      {n > max && " · supera el tope"}
    </p>
  );
}

/**
 * 022: espera antes de responder, POR EMPRESA. El agente no contesta al
 * primer mensaje: espera a que el cliente termine de escribir y responde una
 * vez con todo. Vacío = el default de la instancia.
 */
/**
 * 025 (US4): el WhatsApp del negocio es también el celular personal del
 * dueño. Con esto el agente no le contesta a nadie que el dueño ya conocía
 * desde el celular, y calla ante mensajes personales de números nuevos.
 */
function PersonalNumberSection({
  enabled,
  onSave,
}: {
  enabled: boolean;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <CardTitle>Número personal</CardTitle>
            <CardDescription>
              Activalo si este WhatsApp también es tu celular personal (por
              ejemplo, conectado en modo coexistencia con la app).
            </CardDescription>
          </div>
          <Switch
            checked={enabled}
            aria-label="Este WhatsApp también es mi número personal"
            data-testid="personal-number-switch"
            onClick={() => void onSave({ sharedPersonalNumber: !enabled })}
            className="mt-1"
          />
        </div>
      </CardHeader>
      <CardContent>
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="personal-number-hint">
          <li>
            El agente <strong>no responde</strong> a quienes están en la agenda
            de tu celular, a quienes ya te escribían antes de conectar ni a
            quienes les escribiste vos desde el celular.
          </li>
          <li>A números nuevos sí; si el mensaje es personal, no contesta ni te avisa como escalado.</li>
          <li>Esos mensajes los seguís viendo y respondiendo desde tu celular, como siempre.</li>
        </ul>
        <p className="mt-2 text-xs font-medium" data-testid="personal-number-state">
          {enabled ? "Activado: el agente solo atiende contactos nuevos." : "Desactivado: el agente atiende a todos."}
        </p>
      </CardContent>
    </Card>
  );
}

/** 055: agendar los contactos solos, o dejarlos con su número. */
function AutoNamesSection({
  enabled,
  onSave,
}: {
  enabled: boolean;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <CardTitle>Agendar contactos automáticamente</CardTitle>
            <CardDescription>
              Un contacto nuevo se guarda con el nombre de su perfil de WhatsApp, y
              el agente lo actualiza si la persona le dice cómo se llama. Si lo
              apagás, queda con su número hasta que tu equipo lo agende.
            </CardDescription>
          </div>
          <Switch
            checked={enabled}
            aria-label="Agendar contactos automáticamente"
            data-testid="auto-names-switch"
            onClick={() => void onSave({ autoSaveContactNames: !enabled })}
            className="mt-1"
          />
        </div>
      </CardHeader>
      <CardContent>
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="auto-names-hint">
          <li>Para agendarlo a mano: Bandeja → Detalles → «Agendar contacto».</li>
          <li>Los contactos que ya tienen nombre no cambian.</li>
          <li>
            Los nombres de la agenda de tu celular y los que importes se siguen
            guardando. En Instagram se mantiene el nombre del perfil, porque no hay
            un número para mostrar.
          </li>
          <li>
            Apagado, el agente saluda sin nombre, y las plantillas que usan el
            nombre del contacto muestran el número hasta que lo agendes.
          </li>
        </ul>
        <p className="mt-2 text-xs font-medium" data-testid="auto-names-state">
          {enabled
            ? "Activado: los contactos nuevos se agendan solos."
            : "Desactivado: los contactos nuevos quedan con su número."}
        </p>
      </CardContent>
    </Card>
  );
}

/** 049: la conversación se etiqueta sola cuando llega un comprobante de pago. */
function ReceiptTagSection({
  enabled,
  onSave,
}: {
  enabled: boolean;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <CardTitle>Etiquetar comprobantes de pago</CardTitle>
            <CardDescription>
              Cuando el cliente manda un comprobante, la conversación recibe la
              etiqueta <strong>{PAYMENT_RECEIPT_TAG}</strong>, para filtrarlas en
              la Bandeja y registrar esos pagos.
            </CardDescription>
          </div>
          <Switch
            checked={enabled}
            aria-label="Etiquetar las conversaciones con comprobantes de pago"
            data-testid="receipt-tag-switch"
            onClick={() => void onSave({ tagPaymentReceipts: !enabled })}
            className="mt-1"
          />
        </div>
      </CardHeader>
      <CardContent>
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="receipt-tag-hint">
          <li>Es una etiqueta común: la saca tu equipo a mano cuando registra el pago.</li>
          <li>
            Si el cliente manda otro comprobante después, la conversación vuelve a
            etiquetarse.
          </li>
          <li>
            Mira imágenes y PDF, según lo que describe la IA de Ajustes →
            Inteligencia artificial. Puede equivocarse: no confirma que el pago se
            haya acreditado.
          </li>
        </ul>
        <p className="mt-2 text-xs font-medium" data-testid="receipt-tag-state">
          {enabled
            ? "Activado: las conversaciones con comprobantes se etiquetan solas."
            : "Desactivado: los comprobantes llegan igual, sin etiqueta."}
        </p>
      </CardContent>
    </Card>
  );
}

/**
 * 039: el agente mira los videos que manda el cliente, como las fotos.
 * Apagado por defecto: un video gasta muchos más tokens que una imagen.
 */
function VideoReadingSection({
  enabled,
  onSave,
}: {
  enabled: boolean;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <CardTitle>Ver los videos del cliente</CardTitle>
            <CardDescription>
              El agente mira los videos que le mandan (una falla, un lugar, un
              comprobante grabado) y responde según lo que se ve.
            </CardDescription>
          </div>
          <Switch
            checked={enabled}
            aria-label="El agente mira los videos del cliente"
            data-testid="read-videos-switch"
            onClick={() => void onSave({ readVideos: !enabled })}
            className="mt-1"
          />
        </div>
      </CardHeader>
      <CardContent>
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="read-videos-hint">
          <li>
            Cada video consume <strong>bastantes más tokens</strong> que una foto
            (aprox. un minuto de video equivale a decenas de imágenes): tenelo en
            cuenta en el saldo de tu proveedor de IA.
          </li>
          <li>
            Usa el modelo de visión de Ajustes → Inteligencia artificial; tiene
            que aceptar video (por ejemplo, Gemini).
          </li>
          <li>Videos de hasta 16 MB. El equipo los sigue viendo en la Bandeja igual que siempre.</li>
        </ul>
        <p className="mt-2 text-xs font-medium" data-testid="read-videos-state">
          {enabled
            ? "Activado: el agente mira los videos y responde según lo que se ve."
            : "Desactivado: el agente sabe que llegó un video, pero no lo mira."}
        </p>
      </CardContent>
    </Card>
  );
}

function DelaySection({
  replyDelayMs,
  defaultMs,
  onSave,
}: {
  replyDelayMs: number | null;
  defaultMs: number;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  const [raw, setRaw] = useState(
    replyDelayMs === null ? "" : String(replyDelayMsToSeconds(replyDelayMs))
  );
  useEffect(() => {
    setRaw(replyDelayMs === null ? "" : String(replyDelayMsToSeconds(replyDelayMs)));
  }, [replyDelayMs]);
  const parsed = replyDelaySecondsToMs(raw);
  const invalid = parsed === "invalid";
  const defaultSeconds = replyDelayMsToSeconds(defaultMs);
  const effective = parsed === "invalid" || parsed === null ? defaultSeconds : parsed / 1000;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Espera antes de responder</CardTitle>
        <CardDescription>
          Cuántos segundos espera el agente desde el último mensaje del cliente
          antes de contestar. Con más espera absorbe a quien escribe en varios
          mensajes seguidos y responde una sola vez; con menos, contesta más
          rápido pero puede interrumpir.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="agent-reply-delay">Segundos</Label>
            <Input
              id="agent-reply-delay"
              inputMode="numeric"
              className="w-28"
              placeholder={String(defaultSeconds)}
              value={raw}
              aria-invalid={invalid || undefined}
              data-testid="reply-delay-input"
              onChange={(e) => setRaw(e.target.value)}
            />
          </div>
          <Button
            disabled={invalid}
            data-testid="reply-delay-save"
            onClick={() => void onSave({ replyDelayMs: parsed === "invalid" ? null : parsed })}
          >
            Guardar espera
          </Button>
        </div>
        {invalid ? (
          <p className="text-xs text-destructive" data-testid="reply-delay-error">
            Ingresá un número entero entre 0 y {REPLY_DELAY_MAX_MS / 1000} segundos.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="reply-delay-hint">
            {raw.trim() === ""
              ? `Vacío: usa el valor por defecto de la instancia (${defaultSeconds} s).`
              : effective === 0
                ? "Responde apenas llega cada mensaje: puede interrumpir a quien escribe de a varios."
                : `El agente espera ${effective} s de silencio del cliente antes de responder.`}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * 031: «Cuando alguien del equipo interviene». Si una persona escribe en un
 * chat (desde el CRM o el celular), el agente se calla esta cantidad de
 * minutos; pasado ese tiempo sin que el equipo escriba, vuelve a responder
 * cuando el cliente escribe. La pausa manual y la atención humana vencen
 * igual.
 */
function TeamSilenceSection({
  teamSilenceMs,
  onSave,
}: {
  teamSilenceMs: number | null;
  onSave: (patch: Partial<Profile>) => Promise<unknown>;
}) {
  const toRaw = (ms: number | null) => (ms === null ? "" : String(teamSilenceMsToMinutes(ms)));
  const [raw, setRaw] = useState(toRaw(teamSilenceMs));
  useEffect(() => setRaw(toRaw(teamSilenceMs)), [teamSilenceMs]);
  const parsed = teamSilenceMinutesToMs(raw);
  const invalid = parsed === "invalid";
  const defaultMinutes = teamSilenceMsToMinutes(TEAM_SILENCE_DEFAULT_MS);
  const effective = parsed === "invalid" || parsed === null ? defaultMinutes : teamSilenceMsToMinutes(parsed);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Cuando alguien del equipo interviene</CardTitle>
        <CardDescription>
          Si una persona del equipo escribe en un chat (desde acá o desde el
          celular), el agente se calla para no pisarla. Pasados estos minutos
          sin que el equipo escriba, si el cliente escribe, el agente vuelve a
          responder. Lo mismo vale para la pausa manual y la atención humana.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="agent-team-silence">Minutos</Label>
            <Input
              id="agent-team-silence"
              inputMode="numeric"
              className="w-28"
              placeholder={String(defaultMinutes)}
              value={raw}
              aria-invalid={invalid || undefined}
              data-testid="team-silence-input"
              onChange={(e) => setRaw(e.target.value)}
            />
          </div>
          <Button
            disabled={invalid}
            data-testid="team-silence-save"
            onClick={() => void onSave({ teamSilenceMs: parsed === "invalid" ? null : parsed })}
          >
            Guardar
          </Button>
        </div>
        {invalid ? (
          <p className="text-xs text-destructive" data-testid="team-silence-error">
            Ingresá un número entero entre {TEAM_SILENCE_MIN_MS / 60_000} y {TEAM_SILENCE_MAX_MS / 60_000} minutos.
          </p>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="team-silence-hint">
            {raw.trim() === ""
              ? `Vacío: ${defaultMinutes} minutos.`
              : `El agente se calla ${effective} min después del último mensaje del equipo.`}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function KbSection({
  entries,
  kbSize,
  onChanged,
}: {
  entries: KbEntry[];
  kbSize: { chars: number; warnAt: number; warning: boolean } | null;
  onChanged: () => void;
}) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [block, setBlock] = useState("");

  async function addQa() {
    if (!question.trim() || !answer.trim()) return;
    await fetch("/api/kb", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "qa", question, answer }),
    }).catch(() => null);
    setQuestion("");
    setAnswer("");
    onChanged();
  }

  async function addBlock() {
    if (!block.trim()) return;
    await fetch("/api/kb", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "block", content: block }),
    }).catch(() => null);
    setBlock("");
    onChanged();
  }

  async function remove(id: string) {
    await fetch(`/api/kb/${id}`, { method: "DELETE" }).catch(() => null);
    onChanged();
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>Knowledge base</CardTitle>
            <CardDescription>
              La única fuente de verdad del agente: lo que no está aquí, no lo
              afirma.
            </CardDescription>
          </div>
          {kbSize && (
            <Badge variant={kbSize.warning ? "warning" : "secondary"}>
              {kbSize.chars.toLocaleString("es-MX")} caracteres
            </Badge>
          )}
        </div>
        {kbSize?.warning && (
          <p className="text-xs text-[#8a6d3b]">
            El conocimiento se acerca al límite del contexto del modelo (v1 lo
            inyecta completo en cada turno). Considera depurar entradas.
          </p>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2 rounded-md border p-3">
          <p className="text-sm font-medium">Nueva pregunta / respuesta</p>
          <Input
            placeholder="Pregunta (p. ej. ¿Hacen envíos?)"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <Textarea
            placeholder="Respuesta"
            rows={2}
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
          />
          <Button
            size="sm"
            onClick={() => void addQa()}
            disabled={!question.trim() || !answer.trim()}
          >
            <Plus className="h-4 w-4" /> Agregar P/R
          </Button>
        </div>

        <div className="space-y-2 rounded-md border p-3">
          <p className="text-sm font-medium">Nuevo bloque de texto libre</p>
          <Textarea
            placeholder="Horarios, direcciones, políticas…"
            rows={3}
            value={block}
            onChange={(e) => setBlock(e.target.value)}
          />
          <Button size="sm" onClick={() => void addBlock()} disabled={!block.trim()}>
            <Plus className="h-4 w-4" /> Agregar bloque
          </Button>
        </div>

        <ul className="space-y-2">
          {entries.map((e) => (
            <li
              key={e.id}
              data-testid="kb-entry"
              data-source={e.source ?? "manual"}
              className="flex items-start gap-2 rounded-md border p-3"
            >
              <div className="min-w-0 flex-1 text-sm">
                {e.kind === "qa" ? (
                  <>
                    <p className="font-medium">{e.question}</p>
                    <p className="mt-0.5 text-muted-foreground">{e.answer}</p>
                  </>
                ) : (
                  <p className="whitespace-pre-wrap text-muted-foreground">{e.content}</p>
                )}
                {e.source && e.source !== "manual" && (
                  <span
                    data-testid="kb-source"
                    className="mt-1.5 inline-flex items-center gap-1 rounded-full border border-brand-soft bg-brand-tint px-2 py-0.5 text-[10.5px] font-medium text-brand-text"
                    title={
                      e.source === "trainer"
                        ? "La agregó el agente a partir de lo que le enseñaste en la Bandeja"
                        : e.source === "assistant"
                          ? "Se la enseñaste desde Claude; se deshace en el panel del Entrenador"
                          : "Sugerencia del Laboratorio aplicada"
                    }
                  >
                    {e.source === "trainer" ? "desde el chat" : e.source === "assistant" ? "desde Claude" : "del Laboratorio"}
                  </span>
                )}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Eliminar entrada"
                onClick={() => void remove(e.id)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </li>
          ))}
          {entries.length === 0 && (
            <p className="py-2 text-center text-xs text-muted-foreground">
              Sin entradas todavía: agrega lo que el agente debe saber.
            </p>
          )}
        </ul>
      </CardContent>
    </Card>
  );
}
