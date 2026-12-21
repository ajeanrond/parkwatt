// Parkwatt : relais Cloudflare Worker pour les places libres des parkings SWT (Trèves).
// Le site SWT ne répond pas aux serveurs GitHub et n'autorise pas la lecture depuis le téléphone :
// ce relais lit la page publique, garde le résultat 5 minutes et le rend lisible par l'app.
const PAGE = "https://www.swt.de/seite/aktuell-freie-parkplatze-auf-einen-blick";
const ALLOWED = ["https://ajeanrond.github.io"];
const UA = { "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 parkwatt",
  "Accept-Language": "de-DE,de;q=0.9" };
let ids = null; // identifiants des « server actions » du site SWT (ils changent à chaque mise à jour du site)

async function findIds() {
  const html = await (await fetch(PAGE, { headers: UA })).text();
  const chunks = [...new Set(html.match(/\/_next\/static\/chunks\/[\w\-.]+\.js/g) || [])];
  const found = {};
  for (const c of chunks) {
    const js = await (await fetch("https://www.swt.de" + c, { headers: UA })).text();
    for (const m of js.matchAll(/createServerReference\)\("([0-9a-f]{20,})"[^)]*?"(getParkhausAuslastung|getParkhaus)"\)/g)) found[m[2]] = m[1];
    if (found.getParkhaus && found.getParkhausAuslastung) return found;
  }
  throw new Error("actions SWT introuvables");
}
async function action(id, args) {
  const r = await fetch(PAGE, { method: "POST", body: JSON.stringify(args),
    headers: { ...UA, "Next-Action": id, Accept: "text/x-component", "Content-Type": "text/plain;charset=UTF-8" } });
  const line = (await r.text()).split("\n").find(l => l.startsWith("1:"));
  if (!line) throw new Error("réponse SWT inattendue (" + r.status + ")");
  return JSON.parse(line.slice(2));
}
async function load() {
  if (!ids) ids = await findIds();
  let occ, meta;
  try { [occ, meta] = await Promise.all([action(ids.getParkhausAuslastung, []), action(ids.getParkhaus, [{}])]); }
  catch (e) { ids = await findIds(); [occ, meta] = await Promise.all([action(ids.getParkhausAuslastung, []), action(ids.getParkhaus, [{}])]); }
  const byKey = Object.fromEntries((meta.docs || []).map(d => [d.rahmendaten?.schluessel, d]));
  const items = (occ.data?.parkhaus || []).map(p => {
    const d = byKey[p.phname] || {};
    const info = Object.fromEntries((d.betrDat?.allgemein || []).map(a => [a.name, a.value]));
    return { id: "swt-" + p.phname, name: d.name || p.phname, addr: [d.strasse, d.plz, d.ort].filter(Boolean).join(" "),
      lat: parseFloat(d.xKoordinate), lon: parseFloat(d.yKoordinate), total: p.shortmax, free: p.shortfree,
      open: p.phstate === 1, price: info["Tarife"] || "", height: info["Einfahrtshöhe"] || "" };
  }).filter(p => isFinite(p.lat) && isFinite(p.lon));
  return { updated: `${occ.data?.datum} ${occ.data?.uhrzeit}`, fetched: Math.floor(Date.now() / 1000), items };
}

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get("Origin") || "";
    const cors = { "Access-Control-Allow-Origin": ALLOWED.includes(origin) ? origin : ALLOWED[0], "Vary": "Origin" };
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors, "Access-Control-Allow-Methods": "GET" } });
    const cache = caches.default, key = new Request("https://parkwatt-cache/swt");
    let res = await cache.match(key);
    if (!res) {
      try {
        res = new Response(JSON.stringify(await load()), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" } });
        ctx.waitUntil(cache.put(key, res.clone()));
      } catch (e) {
        return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
};
