# CRM-7 — Agendar un contacto desde la conversación (Playwright, con mocks)

## Camino feliz
1. Entrante wa-mock de un número nuevo → abrir la Bandeja y la conversación.
2. Abrir el panel Detalles: junto al nombre hay un botón «Agendar contacto» (`data-testid="contact-agendar"`).
3. Click: se abre el diálogo «Agendar contacto» con el campo «Nombre» vacío; «Guardar» deshabilitado.
4. Escribir «Alfredo Pérez» → Guardar.
5. El diálogo se cierra; el nombre se ve en el panel, en el encabezado del chat y en la lista, sin recargar.
6. Debajo del nombre: «Nombre puesto a mano por <usuario> · <fecha>».
7. Contactos muestra el mismo nombre.

## Camino triste
1. Interceptar `PATCH /api/contacts/*` con respuesta 500 (o cortar la red).
2. Escribir un nombre → Guardar.
3. El diálogo sigue abierto, aparece el error en español y el nombre no cambia.

## Regresión
- La conversación del Entrenador no muestra el botón.
- Un nuevo entrante del mismo número no pisa el nombre agendado.
