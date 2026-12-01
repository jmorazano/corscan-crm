# Fix: categoría real de las plantillas (dic-2026)

Caso: Altos de Calamuchita. Meta pasó `reserva_recibida` de UTILITY a
MARKETING; los avisos al equipo rebotaban con 131049 y el CRM seguía
mostrando «UTILITY» (el sync solo leía el estado).

Precondición: dev server con mocks (`WA_MOCK_ENABLED=true`,
`META_GRAPH_BASE_URL` → wa-mock), migración 0042 aplicada, owner logueado
con WhatsApp (mock) conectado.

1. Alta de dos plantillas UTILITY y aprobación por
   `POST /api/dev/wa-mock/template-status`. → categoría «Utilidad», sin aviso.
2. `POST /api/dev/wa-mock/template-category {wabaId, name, language,
   category: "MARKETING"}` (sin webhook). → el CRM sigue en UTILITY.
3. `POST /api/templates/sync` → `updated: 1`; `GET /api/templates` devuelve
   `category: MARKETING`, `previousCategory: UTILITY` y `categoryNotice`.
   Repetir el sync → `updated: 0` (idempotente).
4. Igual que 2 con `webhook: true` (evento `template_category_update`) → la
   segunda plantilla queda MARKETING/UTILITY sin sincronizar.
5. Ajustes → Plantillas: etiqueta «Marketing» ámbar + aviso
   `data-testid="category-notice"` en la fila.
6. Sin webhook ni botón: `startTemplateSyncTicker` (cada 6 h, primera pasada a
   los 2 min del arranque) sincroniza todas las empresas conectadas.

Resultado 1-dic-2026: verde (guion en el scratchpad de la sesión, 14/14 PASS).
