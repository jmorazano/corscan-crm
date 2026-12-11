# E2E — Ejemplos reales de las variables de una plantilla (fix dic-2026)

Caso: Altos de Calamuchita creó avisos de pago como Utilidad y Meta los
pasó a Marketing. El CRM le mandaba a Meta «una promo especial» como
ejemplo de TODA variable de texto libre («Seña pendiente: una promo
especial»), y Meta decide la categoría leyendo el cuerpo con los ejemplos.

Mocks: `WA_MOCK_ENABLED=true`, `META_GRAPH_BASE_URL` → wa-mock, empresa con
`waba_a`. Migración 0043 aplicada (`template.variable_examples`).

| # | Paso | Esperado |
|---|---|---|
| 1 | Nueva plantilla es_AR con `{{1}}` nombre + `{{2}}` y `{{3}}` texto libre | Un campo «Ejemplo real» debajo de cada texto libre (no en el nombre); «Escribí un ejemplo real para {{2}}…»; «Crear» deshabilitado |
| 2 | Ejemplo de `{{2}}` = «una promo especial» | Borde y aviso «El ejemplo de {{2}} suena a promoción…» (no bloquea) |
| 3 | `{{2}}` = «$45.000», `{{3}}` = «Alias altos.calamuchita» → Crear | CRM: `variableExamples` `["María","$45.000","Alias altos.calamuchita"]`; mock `GET tplmock_…`: `example.body_text` con esos tres valores |
| 4 | Aprobar en el mock → «Editar» | Los dos campos vienen con los ejemplos guardados |
| 5 | Cambiar SOLO el ejemplo de `{{2}}` a «$50.000» → Guardar | Cuenta como cambio: mock `edits: 1` con el ejemplo nuevo; CRM «Pendiente de Meta» y ejemplos actualizados |
| 6 | «Editar» una plantilla creada antes del fix (`variable_examples` NULL) | Campos vacíos, «Guardar» deshabilitado hasta cargarlos |
| 7 | `POST /api/templates` con texto libre y sin `examples` | 422 «Escribí un ejemplo real para {{2}}…»; Meta no recibe nada |
| 8 | `examples` mal formado | 422 «Ejemplos de variables inválidos» |
| 9 | Vista previa del editor y de la lista | Muestran el ejemplo escrito (la muestra neutra «texto de ejemplo» solo si no hay) |
| 10 | Móvil 375 px | Sin scroll horizontal |

## Resultado (11-dic-2026)

Todo verde en el Browser pane contra el dev server del worktree (puerto
3001). Limpieza: la plantilla de prueba se borró; la vieja no se guardó.
