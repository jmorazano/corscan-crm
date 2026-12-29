# 055 — Agendar contactos automáticamente (opción por empresa)

**Pedido del dueño (29-dic-2026)**: que una empresa pueda pedir que los
contactos NO se agenden solos y queden con su número.

## Qué hace

`agent_profile.auto_save_contact_names` (migración 0044, default `true`: nada
cambia para quien no la toque). Interruptor «Agendar contactos
automáticamente» en Agente, solo propietario.

Apagado:

- **FR-001** Un contacto nuevo de WhatsApp nace con su número como nombre,
  aunque el mensaje traiga el nombre del perfil.
- **FR-002** El agente no cambia el nombre cuando la persona dice cómo se
  llama: el prompt no ofrece `contact_name` y el servidor lo ignora si el
  modelo lo manda igual.
- **FR-003** El equipo lo agenda a mano con «Agendar contacto» (CRM-7).

No cambia:

- Los contactos que ya tienen nombre.
- Los nombres que eligió el negocio: agenda del celular (017), importación,
  alta manual y API.
- Instagram conserva el nombre del perfil (no hay número para mostrar); FR-002
  sí aplica.

## Efectos a la vista

Sin nombre, el agente saluda sin nombre y las plantillas con la variable
«nombre del contacto» muestran el número. La tarjeta lo avisa.

E2E: `tests/e2e/us-055-contact-auto-name.md`.
