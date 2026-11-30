// E2E: comprobantes más robustos (Distrito, 30-nov-2026).
//  - En modo de prueba, un chat con la IA apagada NO recibe el acuse de CRM-6.
//  - Una imagen cuya descripción nombra un comprobante pero que la segunda
//    lectura descarta no se etiqueta ni se acusa.
//  - Regresión: con «todas las conversaciones», la IA apagada a mano sigue
//    acusando un comprobante real.
// Uso: con el dev server en :3000 y los mocks prendidos,
//   node tests/e2e/fixtures/receipt-robust-e2e.mjs
// Deja el perfil de la empresa como estaba.
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { check, done, sleep, BASE } from "./attention-lib.mjs";

const ORG = "org_m9651yzzrnaw62lwo4lm";
const PN = "111111111";
const TAG = "registro-pago-pendiente";
const ACK = "Recibí el comprobante, gracias. Ahora corroboramos el ingreso del pago.";
const url = readFileSync(process.cwd() + "/.env", "utf8").match(/^DATABASE_URL=(.*)$/m)[1];
const sql = postgres(url, { onnotice: () => {} });
const stamp = Date.now().toString().slice(-6);
const phone = (n) => `54935188${stamp}${n}`;

async function inbound(from, body) {
  const r = await fetch(`${BASE}/api/dev/wa-mock/inbound`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phoneNumberId: PN, from, name: `Prueba ${from.slice(-2)}`, ...body }),
  });
  if (!r.ok) throw new Error(`inbound ${r.status} ${await r.text()}`);
}
const image = (from, tag) =>
  inbound(from, { type: "image", mediaId: `mediamock_image_${tag}_${stamp}`, mediaMime: "image/jpeg" });

async function until(fn, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(400);
  }
  return null;
}
async function convOf(from) {
  const [row] = await sql`
    select cv.id, cv.ai_enabled, cv.tags from conversation cv join contact ct on ct.id = cv.contact_id
    where cv.organization_id = ${ORG} and ct.phone = ${from} and not cv.is_test`;
  return row ?? null;
}
const lastImage = async (cv) =>
  (
    await sql`select media_state, media_summary, details from message
      where conversation_id = ${cv} and type = 'image' order by created_at desc limit 1`
  )[0] ?? null;
const acks = async (cv) =>
  Number(
    (await sql`select count(*)::int n from message where conversation_id = ${cv} and direction = 'out' and text = ${ACK}`)[0].n
  );
const outs = async (cv) =>
  Number((await sql`select count(*)::int n from message where conversation_id = ${cv} and direction = 'out'`)[0].n);

/** Espera la lectura del adjunto y un margen para el turno que suelta. */
async function settle(cv) {
  await until(async () => (await lastImage(cv))?.media_state === "ready");
  await sleep(3000);
}

const [prev] = await sql`select enabled, agent_scope, reply_delay_ms, shared_personal_number, tag_payment_receipts
  from agent_profile where organization_id = ${ORG}`;
await sql`update agent_profile set enabled = true, reply_delay_ms = 0, shared_personal_number = false,
  tag_payment_receipts = true, agent_scope = 'selected' where organization_id = ${ORG}`;

try {
  console.log("\n[1. modo de prueba, IA apagada, comprobante real]");
  const a = phone(1);
  await image(a, "ok");
  const ca = await until(() => convOf(a));
  check("la conversación nace con la IA apagada", ca && ca.ai_enabled === false, ca);
  await settle(ca.id);
  const ia = await lastImage(ca.id);
  check("la segunda lectura dice que es un comprobante", ia?.details?.paymentReceipt === true, ia);
  check("se etiqueta igual", (await convOf(a)).tags.includes(TAG));
  check("NO sale el acuse (chat fuera de la prueba)", (await outs(ca.id)) === 0);

  console.log("\n[2. todas las conversaciones, IA apagada a mano]");
  const b = phone(2);
  await inbound(b, { text: "hola" });
  const cb = await until(() => convOf(b));
  check("nace con la IA apagada (modo de prueba)", cb && cb.ai_enabled === false, cb);
  await sleep(1500);
  // Pasa a «todas» sin prender las existentes: este chat queda apagado a mano.
  await sql`update agent_profile set agent_scope = 'all' where organization_id = ${ORG}`;

  await image(b, "notreceipt");
  await settle(cb.id);
  const ib = await lastImage(cb.id);
  check("la descripción nombra un comprobante", /comprobante/i.test(ib?.media_summary ?? ""), ib);
  check("la segunda lectura dice que NO lo es", ib?.details?.paymentReceipt === false, ib);
  check("no se etiqueta", !(await convOf(b)).tags.includes(TAG));
  check("no sale el acuse", (await acks(cb.id)) === 0);

  await image(b, "ok2");
  await settle(cb.id);
  check("un comprobante real sí se acusa (regresión CRM-6)", (await until(async () => (await acks(cb.id)) === 1, 10000)) === true);
  check("y se etiqueta", (await convOf(b)).tags.includes(TAG));
  check("el switch sigue apagado", (await convOf(b)).ai_enabled === false);
} finally {
  await sql`update agent_profile set enabled = ${prev.enabled}, agent_scope = ${prev.agent_scope},
    reply_delay_ms = ${prev.reply_delay_ms}, shared_personal_number = ${prev.shared_personal_number},
    tag_payment_receipts = ${prev.tag_payment_receipts} where organization_id = ${ORG}`;
  await sql.end();
  done();
}
