"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TagChip } from "@/components/tags/tag-chip";
import { adIdInput, sanitizeRuleTag } from "@/lib/contact-origin";
import { MAX_TAG_LENGTH } from "@/lib/tags";

/**
 * 056: los anuncios de Meta que trajeron chats, con la etiqueta que deja cada
 * uno. La automática es `meta-<id>-<título>`; acá se elige otra por anuncio.
 */

type Ad = {
  adId: string;
  titles: string[];
  conversations: number;
  lastAt: string | null;
  customTag: string | null;
  defaultTag: string;
};

const chats = (n: number) => `${n.toLocaleString("es-AR")} ${n === 1 ? "chat" : "chats"}`;

export function AdTagsSection() {
  const [ads, setAds] = useState<Ad[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [newId, setNewId] = useState("");
  const [newTag, setNewTag] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    const res = await fetch("/api/settings/ad-tags").catch(() => null);
    setFailed(!res?.ok);
    if (res?.ok) setAds(((await res.json()) as { ads: Ad[] }).ads);
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  async function save(adId: string, tag: string): Promise<boolean> {
    setSaving(true);
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/settings/ad-tags/${encodeURIComponent(adId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tag }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => null)) as {
      tag?: string;
      conversations?: number;
      error?: { message?: string };
    } | null;
    setSaving(false);
    if (!res?.ok) {
      setError(data?.error?.message ?? "No se pudo guardar la etiqueta.");
      return false;
    }
    const n = data?.conversations ?? 0;
    setNotice(
      n > 0
        ? `Listo: #${data?.tag} quedó en ${chats(n)} de ese anuncio y en los que lleguen.`
        : `Listo: los chats que lleguen por ese anuncio van a llevar #${data?.tag}.`
    );
    await refetch();
    return true;
  }

  async function reset(adId: string) {
    setSaving(true);
    setError(null);
    setNotice(null);
    const res = await fetch(`/api/settings/ad-tags/${encodeURIComponent(adId)}`, {
      method: "DELETE",
    }).catch(() => null);
    setSaving(false);
    if (!res?.ok) {
      setError("No se pudo volver a la etiqueta automática.");
      return;
    }
    setEditing(null);
    setNotice("Los chats nuevos de ese anuncio van a llevar la etiqueta automática. Los que ya estaban conservan la suya.");
    await refetch();
  }

  const cleanDraft = sanitizeRuleTag(draft, MAX_TAG_LENGTH);
  const cleanNew = sanitizeRuleTag(newTag, MAX_TAG_LENGTH);
  const newIdOk = adIdInput.safeParse(newId).success;

  return (
    <section className="space-y-3" data-testid="ad-tags">
      <div>
        <h3 className="text-sm font-medium">Etiqueta de cada anuncio</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Cada anuncio deja su propia etiqueta en la conversación y en el
          contacto:{" "}
          <code className="break-all rounded bg-subtle px-1 text-xs">meta-ID-título</code>.
          Si preferís otra, elegila acá: reemplaza a la automática, también en
          los chats que ya llegaron por ese anuncio. Podés usar la misma en
          varios anuncios.
        </p>
      </div>

      {error && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-md border bg-subtle px-3 py-2 text-sm" data-testid="ad-tags-notice">
          {notice}
        </p>
      )}

      {ads === null ? (
        failed ? (
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            No se pudieron cargar los anuncios.
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              Reintentar
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        )
      ) : ads.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="ad-tags-empty">
          Todavía no llegó nadie por un anuncio. Cuando pase, el anuncio
          aparece acá; si ya sabés su ID, podés cargarlo abajo.
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {ads.map((ad) => {
            const tag = ad.customTag ?? ad.defaultTag;
            const canEdit = adIdInput.safeParse(ad.adId).success;
            return (
              <li key={ad.adId} className="space-y-2 px-3 py-3 text-sm" data-testid={`ad-${ad.adId}`}>
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="break-words font-medium">
                      {ad.titles[0] ?? (ad.conversations > 0 ? "Anuncio sin título" : "Todavía sin chats")}
                      {ad.titles.length > 1 && (
                        <span
                          className="font-normal text-muted-foreground"
                          title={ad.titles.slice(1).join("\n")}
                        >
                          {" "}
                          y {ad.titles.length - 1} {ad.titles.length === 2 ? "título más" : "títulos más"}
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      ID <span className="select-all">{ad.adId}</span>
                      {ad.conversations > 0 && ` · ${chats(ad.conversations)}`}
                      {ad.lastAt &&
                        ` · último ${new Date(ad.lastAt).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })}`}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <TagChip tag={tag} />
                      <span className="text-xs text-muted-foreground">
                        {ad.customTag
                          ? "elegida"
                          : ad.titles.length > 1
                            ? "automática (cambia con cada título)"
                            : "automática"}
                      </span>
                      {ad.conversations > 0 && (
                        <Link
                          href={`/inbox?tags=${encodeURIComponent(tag)}`}
                          className="text-xs text-brand-text underline-offset-2 hover:underline"
                        >
                          Ver chats
                        </Link>
                      )}
                    </div>
                  </div>
                  {canEdit && editing !== ad.adId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(ad.adId);
                        setDraft(ad.customTag ?? "");
                        setError(null);
                        setNotice(null);
                      }}
                      className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      aria-label={`Cambiar la etiqueta del anuncio ${ad.adId}`}
                      title="Cambiar etiqueta"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                  )}
                </div>
                {editing === ad.adId && (
                  <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!cleanDraft || saving) return;
                      void save(ad.adId, draft).then((ok) => ok && setEditing(null));
                    }}
                  >
                    <Input
                      autoFocus
                      value={draft}
                      maxLength={120}
                      placeholder="meta-buenos-aires"
                      aria-label="Etiqueta para este anuncio"
                      onChange={(e) => setDraft(e.target.value)}
                      className="w-full sm:w-60"
                    />
                    <Button type="submit" size="sm" disabled={saving || !cleanDraft}>
                      {saving ? "Guardando…" : "Guardar"}
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => setEditing(null)}>
                      Cancelar
                    </Button>
                    {ad.customTag && (
                      <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => void reset(ad.adId)}>
                        Volver a la automática
                      </Button>
                    )}
                    {cleanDraft && cleanDraft !== draft && (
                      <p className="flex w-full flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        Va a quedar: <TagChip tag={cleanDraft} />
                      </p>
                    )}
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <form
        className="space-y-3 rounded-md border p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newIdOk || !cleanNew || saving) return;
          void save(newId.trim(), newTag).then((ok) => {
            if (!ok) return;
            setNewId("");
            setNewTag("");
          });
        }}
      >
        <p className="text-sm font-medium">Cargar un anuncio por su ID</p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-full space-y-1.5 sm:w-60">
            <label className="text-xs text-muted-foreground" htmlFor="ad-id">
              ID del anuncio (Administrador de anuncios)
            </label>
            <Input
              id="ad-id"
              inputMode="numeric"
              value={newId}
              maxLength={40}
              placeholder="120254979031180427"
              onChange={(e) => setNewId(e.target.value)}
            />
          </div>
          <div className="w-full space-y-1.5 sm:w-60">
            <label className="text-xs text-muted-foreground" htmlFor="ad-tag">
              Etiqueta
            </label>
            <Input
              id="ad-tag"
              value={newTag}
              maxLength={120}
              placeholder="meta-buenos-aires"
              onChange={(e) => setNewTag(e.target.value)}
            />
          </div>
          <Button type="submit" disabled={saving || !newIdOk || !cleanNew}>
            {saving ? "Guardando…" : "Guardar etiqueta"}
          </Button>
        </div>
        {newId.trim() !== "" && !newIdOk && (
          <p className="text-xs text-muted-foreground">El ID son solo números, sin espacios.</p>
        )}
        {cleanNew && cleanNew !== newTag && (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            Va a quedar: <TagChip tag={cleanNew} />
          </p>
        )}
      </form>
    </section>
  );
}
