// E2E de la etiqueta por anuncio (056).
// Uso, con el server y los mocks prendidos:
//   E2E_BASE=http://localhost:3000 node tests/e2e/fixtures/ad-tags-e2e.mjs
// Usa anuncios con id propio de la corrida y borra lo que crea.
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { login, check, done, sleep, BASE } from "./attention-lib.mjs";

const ORG = "org_m9651yzzrnaw62lwo4lm";
const PN = "111111111";
const url = readFileSync(process.cwd() + "/.env", "utf8").match(/^DATABASE_URL=(.*)$/m)[1];
const sql = postgres(url, { onnotice: () => {} });
const stamp = Date.now().toString().slice(-8);
const CBA = `1202549790${stamp}`;
const BUE = `1202560930${stamp}`;
const LATER = `1202561290${stamp}`;
const phone = (n) => `549351${stamp.slice(-6)}${n}`;
const TITLE = "🌲 Suite Premium para Parejas";
const auto = (id) => `meta-${id}-suite-premium-para-parejas`;

async function inbound(from, adId, headline = TITLE) {
  const r = await fetch(`${BASE}/api/dev/wa-mock/inbound`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      phoneNumberId: PN, from, name: `Prueba 056 ${from.slice(-1)}`, text: "Hola, quiero info",
      ...(adId ? { referral: { source_id: adId, source_type: "ad", source_url: "https://fb.me/056", headline, ctwa_clid: `clid-${from}-${adId}` } } : {}),
    }),
  });
  if (!r.ok) throw new Error(`inbound ${r.status} ${await r.text()}`);
}
async function rowOf(from) {
  const [row] = await sql`select cv.id, cv.tags cv_tags, cv.ig_origin, ct.tags ct_tags from conversation cv
    join contact ct on ct.id = cv.contact_id
    where cv.organization_id = ${ORG} and ct.phone = ${from} and not cv.is_test`;
  return row;
}
async function chat(from, ...ad) {
  await inbound(from, ...ad);
  for (let i = 0; i < 40; i++) {
    const row = await rowOf(from);
    if (row && (!ad[0] || (row.ig_origin?.ref === ad[0] && row.ct_tags.some((t) => t.startsWith("meta-"))))) return row;
    await sleep(150);
  }
  throw new Error(`no entró el chat de ${from}`);
}
const both = (row, tag) => row.cv_tags.includes(tag) && row.ct_tags.includes(tag);
const none = (row, tag) => !row.cv_tags.includes(tag) && !row.ct_tags.includes(tag);

try {
  const owner = await login("e2e@vocero.test", "E2eVocero2026!");
  await owner.api("/api/workspaces/switch", { method: "POST", body: { organizationId: ORG } });
  const put = (id, tag) => owner.api(`/api/settings/ad-tags/${id}`, { method: "PUT", body: { tag } });

  console.log("\n[1. automática: mismo título, dos anuncios]");
  let a = await chat(phone(1), CBA);
  let b = await chat(phone(2), BUE);
  check("Córdoba en conversación y contacto", both(a, auto(CBA)), a);
  check("Buenos Aires en conversación y contacto", both(b, auto(BUE)), b);
  check("sigue wa-anuncio y la del mes", a.cv_tags.includes("wa-anuncio") && a.ct_tags.some((t) => /^meta-ads-\d{4}-\d{2}$/.test(t)), a);
  const organic = await chat(phone(3), null);
  check("sin anuncio no hay etiqueta", !organic.cv_tags.some((t) => t.startsWith("meta-")), organic);

  console.log("\n[2. la Bandeja filtra y la ficha recibe el ID]");
  const list = await owner.api(`/api/conversations?tags=${auto(BUE)}&limit=50`);
  check("el filtro trae solo Buenos Aires", list.json?.conversations.length === 1 && list.json.conversations[0].id === b.id, list.json?.conversations?.length);
  const o = list.json?.conversations[0]?.igOrigin;
  check("viaja el ID, no lo interno", o?.ref === BUE && !("clickId" in o) && !("adTagged" in o), o);

  console.log("\n[3. etiqueta propia: reemplaza también en lo que ya llegó]");
  await chat(phone(4), CBA, "Altos de Calamuchita");
  const saved = await put(CBA, "Meta Córdoba Santa Fe");
  check("guarda saneada y dice cuántos chats", saved.status === 200 && saved.json.tag === "meta-cordoba-santa-fe" && saved.json.conversations === 2, saved);
  a = await rowOf(phone(1));
  check("reemplazó a la automática", both(a, "meta-cordoba-santa-fe") && none(a, auto(CBA)), a);
  const d = await rowOf(phone(4));
  check("unifica los distintos títulos del anuncio", both(d, "meta-cordoba-santa-fe") && !d.ct_tags.some((t) => t.startsWith(`meta-${CBA}`)), d);
  check("el otro anuncio no se tocó", both(await rowOf(phone(2)), auto(BUE)));
  const e = await chat(phone(5), CBA);
  check("un chat nuevo ya entra con la propia", both(e, "meta-cordoba-santa-fe") && none(e, auto(CBA)), e);

  console.log("\n[4. cambiarla, cargar un ID sin chats y volver a la automática]");
  await put(CBA, "meta-cba");
  a = await rowOf(phone(1));
  check("el cambio reemplaza a la anterior", both(a, "meta-cba") && none(a, "meta-cordoba-santa-fe"), a);
  check("ID sin chats: 0 conversaciones", (await put(LATER, "meta-miradores")).json?.conversations === 0);
  const ads = (await owner.api("/api/settings/ad-tags")).json.ads;
  const cba = ads.find((x) => x.adId === CBA);
  check("el listado agrupa por ID", cba?.conversations === 3 && cba.titles.length === 2 && cba.customTag === "meta-cba", cba);
  check("el ID sin chats aparece", ads.some((x) => x.adId === LATER && x.conversations === 0));
  check("el primer chat del ID precargado", both(await chat(phone(6), LATER), "meta-miradores"));
  check("volver a la automática", (await owner.api(`/api/settings/ad-tags/${CBA}`, { method: "DELETE" })).status === 200);
  check("lo ya etiquetado queda", both(await rowOf(phone(1)), "meta-cba"));
  check("el nuevo usa la automática", both(await chat(phone(7), CBA), auto(CBA)));

  console.log("\n[5. una persona que tocó los dos anuncios]");
  const two = await chat(phone(2), CBA);
  check("conserva las dos etiquetas y el último ID", both(two, auto(CBA)) && both(two, auto(BUE)) && two.ig_origin.ref === CBA, two);

  console.log("\n[6. rechazos y permisos]");
  check("ID inválido → 422", (await put("abc", "x")).status === 422);
  check("etiqueta vacía → 4xx", [400, 422].includes((await put(CBA, "🌲")).status));
  check("borrar una inexistente → 404", (await owner.api(`/api/settings/ad-tags/999999999`, { method: "DELETE" })).status === 404);
  check("sin sesión → 401", (await fetch(`${BASE}/api/settings/ad-tags`)).status === 401);
  const [socio] = await sql`select id from "user" where email = 'socio@vocero.test'`;
  const added = await sql`insert into member (id, organization_id, user_id, role, created_at)
    values ('mem_056_socio', ${ORG}, ${socio.id}, 'member', now()) on conflict do nothing returning id`;
  try {
    const member = await login("socio@vocero.test", "Vocero2026!");
    const sw = await member.api("/api/workspaces/switch", { method: "POST", body: { organizationId: ORG } });
    if (sw.status !== 200) throw new Error("el socio no pudo entrar a la empresa");
    check("miembro no ve ni cambia (403)", (await member.api("/api/settings/ad-tags")).status === 403
      && (await member.api(`/api/settings/ad-tags/${CBA}`, { method: "PUT", body: { tag: "x" } })).status === 403);
  } finally {
    if (added.length) await sql`delete from member where id = 'mem_056_socio'`;
  }
} finally {
  await sql`delete from ad_tag_rule where organization_id = ${ORG} and ad_id in ${sql([CBA, BUE, LATER])}`;
  await sleep(1500); // que terminen los turnos del agente en curso
  await sql`delete from contact where organization_id = ${ORG} and phone in ${sql([1, 2, 3, 4, 5, 6, 7].map(phone))}`;
  await sql.end();
}
done();
