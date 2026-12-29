# 055 — Agendar contactos automáticamente (con mocks)

1. Agente → «Agendar contactos automáticamente» aparece activado.
2. Apagarlo → «Desactivado…»; recargar: sigue apagado.
3. Entrante de un número nuevo con perfil «Perfil Mock» y texto «hola, me llamo
   Santiago Pintos [E2E_SIN_NOTA]» (perilla del ai-mock que manda
   `contact_name: "Alejandra"` aunque el prompt no lo ofrezca) → en la Bandeja el contacto es su número. El agente
   contesta y el nombre sigue siendo el número.
4. Detalles → «Agendar contacto» → «Santiago P.» → el nombre se ve en la lista.
   Otro entrante no lo pisa.
5. Prenderlo → número nuevo con perfil «Perfil Mock» y «hola» → entra como
   «Perfil Mock»; al escribir «[E2E_SIN_NOTA]» pasa a «Alejandra».

## Camino triste

- Miembro: `PUT /api/agent/profile` → 403.
- `{"autoSaveContactNames":"no"}` → 422/400 y nada cambia.
