# 056 · Etiqueta por anuncio de Meta

**Pedido** (Altos de Calamuchita, 29-dic-2026): dos conjuntos de anuncios con
el mismo aviso («Suite Premium para Parejas») dejaban la misma etiqueta y no
se sabía de cuál venía cada chat. El `source_id` ya se guardaba (035,
`conversation.ig_origin.ref`), pero no se veía ni se usaba para etiquetar.

## Qué hace

1. **Automática**: cada anuncio deja `meta-<id>-<título>` (antes
   `meta-<título>`, 043). Sin título, `meta-<id>`; sin id, `meta-<título>`.
   Tope de etiqueta: 40 → 64 caracteres.
2. **Propia por anuncio** (Ajustes → Origen de contactos, propietario): por ID
   se elige otra y REEMPLAZA a la automática, también en lo que ya llegó.
   Sirve para IDs que todavía no trajeron chats y se puede repetir entre
   anuncios. «Volver a la automática» vale para los chats nuevos: lo ya
   etiquetado queda.
3. **En la conversación y en el contacto**: la primera la filtra la Bandeja; la
   segunda, Contactos y Campañas. `wa-anuncio` y `meta-ads-AAAA-MM` siguen.
4. **ID del anuncio en la ficha** de la conversación.

## Decisiones

- Completado al arrancar, UNA vez por conversación (`ig_origin.adTagged`): una
  etiqueta sacada a mano no vuelve con el próximo deploy.
- Las `meta-<título>` ya puestas NO se borran (puede haber campañas que las
  usen), pero los contactos nuevos ya no la reciben.
- Quien toca dos anuncios conserva las dos etiquetas; el origen de la ficha es
  el último (035).
- `tag_contacts` (046) acepta el id de un anuncio dentro de la etiqueta; sigue
  rechazando teléfonos.
- Fuera de alcance: anuncios en Métricas y cruce con reservas.

Datos: tabla `ad_tag_rule` (única por empresa + anuncio), migración 0045.
E2E: `tests/e2e/fixtures/ad-tags-e2e.mjs`.
