/**
 * Hook de arranque de Next. El trabajo real vive en instrumentation-node.ts
 * (import dinámico condicionado al runtime para que el bundler edge no
 * intente resolver dependencias de Node como `postgres`).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { cleanupOrphanRuns } = await import("./instrumentation-node");
    await cleanupOrphanRuns();
    const { backfillContactPhones } = await import(
      "./server/contacts-backfill"
    );
    await backfillContactPhones();
    // 043: etiqueta por anuncio de los contactos que ya llegaron por uno
    // (re-ejecutable, solo suma lo que falta; en segundo plano).
    const { backfillAdTags } = await import("./server/contact-origin");
    void backfillAdTags();
    // 004: las campañas en curso retoman solas (at-most-once) y el ticker
    // reanuda las pausadas por cupo cuando la ventana móvil libera.
    const { reviveCampaigns } = await import("./server/campaigns/runner");
    await reviveCampaigns();
    // 023: renovación en proceso de los tokens de Instagram (60 días). Sin
    // Instagram habilitado no hay filas y el barrido no hace nada.
    const { startInstagramTokenTicker } = await import("./server/instagram/integration");
    startInstagramTokenTicker();
    // 036: las retomas del agente al vencer la ventana del equipo viven en
    // memoria; un reinicio las reprograma.
    const { rescheduleTeamResumes } = await import("./server/ai/pipeline");
    await rescheduleTeamResumes();
    // 040: barrido diario de los asistentes (códigos y tokens vencidos,
    // conexiones sin uso, registro de más de 90 días).
    const { startAssistantsSweepTicker } = await import("./server/assistants/grants");
    startAssistantsSweepTicker();
    // 042: seguimientos automáticos (cada minuto; solo empresas que lo
    // encendieron).
    const { startFollowUpTicker } = await import("./server/follow-up/sweep");
    startFollowUpTicker();
    // 044: leads de etapas abiertas → perdido tras N días sin respuesta
    // (cada 15 minutos; solo empresas que lo encendieron).
    const { startStaleTicker } = await import("./server/inbox/lead-stale");
    startStaleTicker();
    // 048: esperas de clientes que necesitan a una persona (cada minuto:
    // las concilia y avisa al propietario si la empresa lo encendió).
    const { startAttentionTicker } = await import("./server/attention/sweep");
    startAttentionTicker();
    // 051: calendarios iCal de las unidades (cada minuto mira cuáles tienen
    // más de 15 min sin leer; de a una y espaciadas).
    const { startIcalTicker } = await import("./server/ical/sync");
    startIcalTicker();
    // Categoría de las plantillas: Meta las recategoriza sola (UTILITY →
    // MARKETING) y el CRM debe verlo aunque el webhook no esté suscripto.
    const { startTemplateSyncTicker } = await import("./server/whatsapp/templates");
    startTemplateSyncTicker();
  }
}
