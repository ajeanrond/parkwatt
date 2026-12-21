"use strict";
/* Parkwatt v1 : où me garer et recharger, en un coup d'œil.
   Sources : Ville de Luxembourg (parkings en direct), Chargy (bornes LU),
   Google Places (bornes en direct, 4 pays, clé de l'utilisatrice),
   OpenStreetMap (parkings publics, WC, cafés, bornes sans dispo). */

const R5 = { kwh: 52, dcMax: 100, acMax: 11 };
// relais Cloudflare des places libres SWT (Trèves), voir cloudflare/swt-relay.js
const SWT_RELAY = "https://parkwatt-swt.audrey-jeanrond.workers.dev/";
const RADIUS = 1500;           // m autour de la destination
const WALK = 75;               // m par minute à pied (avec détours)
const $ = id => document.getElementById(id);

// ---------- réglages (stockés sur le téléphone uniquement)
const store = {
  get() { try { return JSON.parse(localStorage.getItem("pw-settings")) || {}; } catch { return {}; } },
  set(v) { localStorage.setItem("pw-settings", JSON.stringify(v)); }
};
let S = Object.assign({ key: "", badge: "chargemap", favs: [] }, store.get());
let state = { mode: "charge", dur: 1, dest: null, results: [] };
let runId = 0;

// ---------- utilitaires
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function dist(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const walkMin = m => Math.max(1, Math.round(m * 1.25 / WALK));
function ago(ts) {
  if (!ts) return "";
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? "à l'instant" : m < 60 ? `il y a ${m} min` : `il y a ${Math.round(m / 60)} h`;
}
async function getJSON(url, opt = {}, ms = 15000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal }, opt));
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160)}`);
    return await r.json();
  } finally { clearTimeout(t); }
}
const say = (t, err) => { $("msg").textContent = t; $("msg").className = "msg" + (err ? " err" : ""); };

// ---------- géocodage (OpenStreetMap Nominatim)
async function geocode(q) {
  const fav = S.favs.find(f => f.name.toLowerCase() === q.trim().toLowerCase());
  if (fav) q = fav.addr;
  const u = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=fr&countrycodes=lu,de,fr,be&q=" + encodeURIComponent(q);
  const r = await getJSON(u);
  if (!r.length) throw new Error("Adresse introuvable");
  return { name: r[0].name || r[0].display_name.split(",")[0], full: r[0].display_name, lat: +r[0].lat, lon: +r[0].lon };
}
function here() {
  return new Promise((ok, ko) => navigator.geolocation
    ? navigator.geolocation.getCurrentPosition(p => ok({ name: "Ma position", lat: p.coords.latitude, lon: p.coords.longitude }),
      () => ko(new Error("Position indisponible")), { enableHighAccuracy: true, timeout: 12000 })
    : ko(new Error("GPS indisponible")));
}

// ---------- sources
async function luxParkings() {
  try { const d = await getJSON("data/lux-parkings.json?t=" + Date.now()); return { items: d.items || [], fetched: d.fetched * 1000 }; }
  catch { return { items: [], fetched: 0 }; }
}
async function trierParkings() {
  try { const d = await getJSON(SWT_RELAY || "data/trier-parkings.json?t=" + Date.now(), {}, 12000); return { items: d.items || [], fetched: d.fetched * 1000 }; }
  catch { return { items: [], fetched: 0 }; }
}
async function chargy() {
  try { const d = await getJSON("data/chargy.json?t=" + Date.now()); return { items: d.items || [], fetched: d.fetched * 1000 }; }
  catch { return { items: [], fetched: 0 }; }
}
// Chargy : nombre de connecteurs libres / en panne, calculé par scripts/fetch_data.py
function parseChargy(it) {
  return { src: "Chargy", name: it.name || "Borne Chargy", addr: it.addr, lat: it.lat, lon: it.lon,
    free: it.total ? it.free : null, total: it.total || null, out: it.out || 0, kw: it.kw || 22, chargemap: true, live: it.total > 0 };
}
async function googleChargers(c) {
  if (!S.key) return { items: [], error: "" };
  try {
    const d = await getJSON("https://places.googleapis.com/v1/places:searchNearby", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": S.key,
        "X-Goog-FieldMask": "places.id,places.displayName,places.location,places.formattedAddress,places.evChargeOptions,places.paymentOptions" },
      body: JSON.stringify({ includedTypes: ["electric_vehicle_charging_station"], maxResultCount: 20, rankPreference: "DISTANCE",
        locationRestriction: { circle: { center: { latitude: c.lat, longitude: c.lon }, radius: RADIUS } } })
    });
    return { items: (d.places || []).map(p => {
      const ag = (p.evChargeOptions && p.evChargeOptions.connectorAggregation) || [];
      // la R5 n'utilise que Type 2 (AC) et CCS (DC)
      const ok = ag.filter(a => /TYPE_2|CCS_COMBO_2|UNSPECIFIED/.test(a.type || ""));
      const use = ok.length ? ok : ag;
      const has = use.some(a => a.availableCount != null);
      const sum = k => use.reduce((s, a) => s + (a[k] || 0), 0);
      const upd = use.map(a => Date.parse(a.availabilityLastUpdateTime || "")).filter(x => x).sort().pop();
      return { src: "Google", name: p.displayName?.text || "Borne", addr: p.formattedAddress, lat: p.location.latitude, lon: p.location.longitude,
        free: has ? sum("availableCount") : null, total: sum("count") || p.evChargeOptions?.connectorCount || null,
        out: sum("outOfServiceCount"), kw: Math.max(0, ...use.map(a => a.maxChargeRateKw || 0)) || null,
        card: p.paymentOptions?.acceptsCreditCards, live: has, updated: upd || 0 };
    }), error: "" };
  } catch (e) { return { items: [], error: String(e.message || e) }; }
}
async function osm(c) {
  const q = `[out:json][timeout:20];(
    nwr(around:${RADIUS},${c.lat},${c.lon})[amenity=parking];
    nwr(around:${RADIUS},${c.lat},${c.lon})[amenity=charging_station];
    nwr(around:${RADIUS + 300},${c.lat},${c.lon})[amenity~"^(toilets|cafe|fast_food|restaurant)$"];
  );out center tags;`;
  try {
    // plusieurs serveurs OpenStreetMap en parallèle : on garde le plus rapide
    const opt = { method: "POST", body: "data=" + encodeURIComponent(q), headers: { "Content-Type": "application/x-www-form-urlencoded" } };
    const d = await Promise.any(OVERPASS.map(u => getJSON(u, opt, 30000)));
    return (d.elements || []).map(e => ({ t: e.tags || {}, lat: e.lat ?? e.center?.lat, lon: e.lon ?? e.center?.lon })).filter(e => e.lat);
  } catch { return []; }
}
const street = t => [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" ") + (t["addr:city"] ? ", " + t["addr:city"] : "");
const PTYPE = { "multi-storey": "Parking couvert", underground: "Parking souterrain", surface: "Parking à ciel ouvert",
  street_side: "En rue", lane: "En rue", "on_kerb": "En rue", rooftop: "Parking en toiture" };
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"];
const PRIVATE = /^(private|customers|permit|residents|delivery|no|destination|employees|agricultural|forestry|military)$/;

// ---------- assemblage
function build(dest, lux, chg, goo, os) {
  const now = Date.now();
  const near = (arr, p, m) => arr.filter(x => dist(x, p) <= m);
  const svc = os.filter(e => /^(toilets|cafe|fast_food|restaurant)$/.test(e.t.amenity));
  const services = p => {
    const n = near(svc, p, 250);
    return { wc: n.some(e => e.t.amenity === "toilets"), cafe: n.filter(e => e.t.amenity !== "toilets").length };
  };
  // parkings : Ville de Luxembourg en direct + OSM publics
  const live = lux.items.filter(p => dist(p, dest) <= RADIUS + 500).map(p => ({ src: p.src || "Ville de Luxembourg", name: p.name, lat: p.lat, lon: p.lon,
    free: p.open && !p.broken ? p.free : 0, total: p.total, trend: p.trend, ecars: p.ecars, wc: p.wc, price: p.price, live: true, closed: !p.open,
    addr: p.addr || (p.district ? "Quartier " + p.district : ""), where: "Parking public", height: p.height }));
  let hidden = 0;
  const osmPark = os.filter(e => e.t.amenity === "parking").filter(e => {
    const a = (e.t.access || "yes").toLowerCase();
    if (PRIVATE.test(a) || e.t.parking === "garage_boxes") { hidden++; return false; }
    return !live.some(l => dist(l, e) < 120);
  }).map(e => ({ src: "OpenStreetMap", name: e.t.name || (e.t.parking === "street_side" || e.t.parking === "lane" ? "Stationnement en rue" : "Parking public"),
    lat: e.lat, lon: e.lon, free: null, total: e.t.capacity ? parseInt(e.t.capacity) : null, fee: e.t.fee, live: false,
    addr: street(e.t), where: PTYPE[e.t.parking] || "Parking public" }));
  const parkings = live.concat(osmPark);

  let opts = [];
  if (state.mode === "charge") {
    const chargers = goo.items.slice();
    for (const c of chg.items.map(parseChargy).filter(c => dist(c, dest) <= RADIUS)) {
      const g = chargers.find(x => dist(x, c) < 60);
      if (g) { g.chargemap = true; if (!g.live && c.live) Object.assign(g, { free: c.free, total: c.total, out: c.out, live: true, src: "Chargy + Google" }); }
      else chargers.push(c);
    }
    for (const e of os.filter(e => e.t.amenity === "charging_station")) {
      const a = (e.t.access || "yes").toLowerCase();
      if (PRIVATE.test(a)) { hidden++; continue; }
      if (chargers.some(x => dist(x, e) < 60)) continue;
      const kw = Math.max(0, ...Object.entries(e.t).filter(([k]) => /socket:.*:output/.test(k)).map(([, v]) => parseFloat(v) || 0));
      chargers.push({ src: "OpenStreetMap", name: e.t.name || e.t.operator || "Borne", lat: e.lat, lon: e.lon, free: null,
        total: parseInt(e.t.capacity) || null, out: 0, kw: kw || null, live: false, osmOp: e.t.operator || "", addr: street(e.t) });
    }
    opts = chargers.map(c => {
      const pk = parkings.filter(p => p.live && dist(p, c) < 200).sort((a, b) => dist(a, c) - dist(b, c))[0];
      const op = os.filter(e => e.t.amenity === "parking" && dist(e, c) < 60).sort((a, b) => dist(a, c) - dist(b, c))[0];
      const where = pk ? "Dans " + pk.name : op ? (op.t.name ? "Dans " + op.t.name : PTYPE[op.t.parking] || "Sur un parking")
        + (op.t.access && PRIVATE.test(op.t.access) ? " (accès réservé ?)" : "") : c.src === "Chargy" ? "" : "";
      return Object.assign({}, c, { kind: "charge", d: dist(c, dest), park: pk || null, sv: services(c), where });
    });
  } else {
    opts = parkings.map(p => Object.assign({}, p, { kind: "park", d: dist(p, dest), sv: services(p),
      evNear: goo.items.concat(chg.items.map(parseChargy)).filter(c => dist(c, p) < 150).length }));
  }
  opts = opts.filter(o => o.d <= RADIUS);
  opts.forEach(score);
  opts.sort((a, b) => a.tier - b.tier || b.score - a.score);
  return { opts: opts.slice(0, 12), hidden, freshLux: lux.fetched, freshChg: chg.fetched, gErr: goo.error, nG: goo.items.length };
}

function gainPct(kw) {
  if (!kw) return null;
  const p = kw > 22 ? Math.min(kw, R5.dcMax) * 0.7 : Math.min(kw, R5.acMax) * 0.9;
  return Math.min(80, Math.round(p * state.dur / R5.kwh * 100));
}
function badgeOk(o) {
  if (S.badge === "chargemap") return o.chargemap ? true : null;  // null = inconnu
  return o.card === true ? true : o.card === false ? false : null;
}
function score(o) {
  const w = walkMin(o.d);
  let s = 62 - Math.min(40, w * 2.2);
  if (o.kind === "charge") {
    const g = gainPct(o.kw) ?? 20;
    s += state.dur === 1 ? Math.min(30, g * 0.5) - 10 : (o.kw && o.kw > 50 ? -8 : 6);   // DC 4-8 h : frais d'occupation probables
    if (o.free != null) s += Math.min(10, o.free * 4);
    if (o.out) s -= 10;
    if (o.park && o.park.free > 0) s += 5;
    o.badge = badgeOk(o);
    const freeOk = o.free == null ? null : o.free > 0;
    o.hs = o.total ? o.out / o.total >= 0.5 : false;
    o.tier = o.badge === false || freeOk === false ? 3 : o.hs ? 2 : freeOk === null ? 1 : 0;
  } else {
    if (o.free != null) s += Math.min(15, o.free / 10);
    if (o.closed) s -= 50;
    o.tier = o.free === 0 || o.closed ? 3 : o.live ? 0 : 1;
  }
  if (o.sv.wc) s += 4; s += Math.min(6, o.sv.cafe * 2);
  o.score = Math.max(1, Math.min(99, Math.round(s)));
}

// ---------- affichage
function place(o) {
  const a = (o.addr || "").split(",").slice(0, 2).join(",").trim();
  const parts = [o.where, a].filter(Boolean);
  return parts.length ? `<p class="addr">${esc(parts.join(" · "))}</p>` : "";
}
const ARROW = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11 21 3l-8 18-2-8-8-2z" fill="#ffd21f" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
const nav = o => `https://www.google.com/maps/dir/?api=1&destination=${o.lat.toFixed(6)},${o.lon.toFixed(6)}&travelmode=driving&dir_action=navigate`;
const U = '<span class="unk">?</span>';  // inconnu (jamais « — », qui ressemble à 0)
const n = v => v == null ? U : v;
function cells(o) {
  if (o.kind === "charge") return [
    [o.free == null ? U : `${o.free}<small>/${n(o.total)}</small>`, "bornes libres", true],
    [o.park ? n(o.park.free) : U, "places libres", true],
    [o.kw ? Math.round(o.kw) : U, "kW"],
    [walkMin(o.d), "min à pied"]];
  return [
    [n(o.free), "places libres", true],
    [o.total ?? U, "places au total"],
    [o.ecars ?? o.evNear ?? U, "bornes"],
    [walkMin(o.d), "min à pied"]];
}
function flags(o) {
  let f = "";
  if (o.hs) f += '<span class="flag">souvent HS</span>';
  else if (o.out) f += `<span class="flag">${o.out} HS</span>`;
  if (o.badge === false) f += '<span class="flag grey">badge refusé</span>';
  if (o.closed) f += '<span class="flag">fermé</span>';
  return f;
}
function details(o) {
  const p = [];
  if (o.kind === "charge") {
    const g = gainPct(o.kw); if (g != null) p.push(`Recharge en ${state.dur} h : <b>+${g} %</b>${o.kw > 100 ? " (R5 : 100 kW max)" : ""}`);
    p.push(`Badge : ${o.badge === true ? "accepté" : o.badge === false ? "refusé" : "à vérifier"}`);
    if (o.park) p.push(`Parking à côté : ${esc(o.park.name)}, ${n(o.park.free)} places libres`);
    if (o.addr) p.push(esc(o.addr));
  } else {
    if (o.trend) p.push(o.trend > 0 ? "Se libère" : "Se remplit");
    if (o.fee) p.push(`Payant : ${o.fee === "no" ? "non" : "oui"}`);
    if (o.price) p.push(esc(o.price.slice(0, 160)));
    if (o.height) p.push("Hauteur max : " + esc(o.height));
  }
  p.push(`WC : ${o.sv.wc || o.wc ? "oui" : "non trouvé"} · Cafés/restos : ${o.sv.cafe}`);
  p.push(`Source : ${esc(o.src)}${o.live ? " (en direct)" : " (pas de dispo en direct)"}`);
  return p.map(x => `<p>${x}</p>`).join("");
}
function render(r) {
  const { opts } = r; state.results = opts;
  const best = opts[0];
  if (!best) { $("best").hidden = true; $("list").innerHTML = ""; $("map").hidden = true; $("sources").textContent = ""; say("Rien trouvé à moins de 20 min à pied. Essaie une autre adresse."); return; }
  say("");
  const fresh = best.src.includes("Google") && best.updated ? ago(best.updated) : best.src.includes("Ville") || best.src.includes("SWT") || best.park ? ago(r.freshLux) : best.src.includes("Chargy") ? ago(r.freshChg) : "";
  $("best").hidden = false;
  $("best").innerHTML = `<div class="bh"><span>Meilleur choix${fresh ? " · données " + fresh : ""}</span><span>${best.score}/100</span></div>
    <h2>${esc(best.name)}${flags(best)}</h2>${place(best)}
    <div class="bg">${cells(best).map(([v, l, h]) => `<div class="${h ? "hl" : ""}"><b>${v}</b><small>${l}</small></div>`).join("")}</div>
    <a class="go" href="${nav(best)}" target="_blank" rel="noopener">${ARROW} On y va</a>`;
  $("list").innerHTML = opts.slice(1).map((o, i) => `<li tabindex="0" aria-expanded="false">
    <div class="rk">${i + 2}<small>${o.score}/100</small></div>
    <div><h3>${esc(o.name)}${flags(o)}</h3>${place(o)}
      <div class="nums ${o.tier >= 3 ? "muted" : ""}">${cells(o).map(([v, l]) => `<div><b>${v}</b><small>${l}</small></div>`).join("")}</div></div>
    <div class="more">${details(o)}</div>
    <a class="go" href="${nav(o)}" target="_blank" rel="noopener">${ARROW} On y va</a></li>`).join("");
  drawMap(opts);
  const notes = [];
  if (r.hidden) notes.push(`${r.hidden} lieu${r.hidden > 1 ? "x" : ""} réservé${r.hidden > 1 ? "s" : ""} (résidents, abonnés, clients) masqué${r.hidden > 1 ? "s" : ""}.`);
  if (state.mode === "charge" && !S.key) notes.push("Ajoute ta clé Google dans les réglages pour voir les bornes libres hors Luxembourg.");
  if (r.gErr) notes.push("Google ne répond pas : " + esc(r.gErr.slice(0, 120)));
  $("sources").innerHTML = notes.join(" ");
}

// ---------- carte (Leaflet + OpenStreetMap)
let map = null, layer = null;
function drawMap(opts) {
  const el = $("map");
  if (!window.L || !state.dest) { el.hidden = true; return; }
  el.hidden = false;
  if (!map) {
    map = L.map(el, { zoomControl: false, attributionControl: true });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
    layer = L.layerGroup().addTo(map);
  }
  layer.clearLayers();
  const pts = [[state.dest.lat, state.dest.lon]];
  L.marker([state.dest.lat, state.dest.lon], { icon: L.divIcon({ className: "pin-dest", html: "★", iconSize: [30, 30] }) })
    .addTo(layer).bindPopup(esc(state.dest.name));
  opts.forEach((o, i) => {
    const cls = o.tier >= 3 ? "bad" : o.tier >= 1 ? "mid" : "ok";
    L.marker([o.lat, o.lon], { icon: L.divIcon({ className: "pin pin-" + cls + (i === 0 ? " pin-best" : ""), html: String(i + 1), iconSize: [28, 28] }) })
      .addTo(layer).bindPopup(`<b>${i + 1}. ${esc(o.name)}</b><br>${esc([o.where, o.addr].filter(Boolean).join(" · "))}<br><a href="${nav(o)}" target="_blank" rel="noopener">On y va</a>`);
    pts.push([o.lat, o.lon]);
  });
  map.invalidateSize();
  map.fitBounds(pts, { padding: [24, 24], maxZoom: 17 });
}

// ---------- recherche
async function run(destPromise) {
  say("Recherche…");
  $("best").hidden = true; $("list").innerHTML = ""; $("sources").textContent = "";
  try {
    const dest = await destPromise; state.dest = dest;
    const osP = osm(dest);   // OpenStreetMap peut être lent : on affiche d'abord les données en direct
    const [lux0, tri, chg, goo] = await Promise.all([luxParkings(), trierParkings(), chargy(), googleChargers(dest)]);
    // parkings en direct : Ville de Luxembourg + SWT Trèves, même format
    const lux = { items: lux0.items.concat(tri.items.map(p => Object.assign({ src: "SWT Trèves", trend: 0, broken: false }, p))),
      fetched: Math.min(...[lux0.fetched, tri.fetched].filter(Boolean)) || 0 };
    const id = ++runId;
    const first = build(dest, lux, chg, goo, []);
    if (first.opts.length) { render(first); $("sources").textContent = "Ajout des parkings publics, WC et cafés…"; }
    else say("Recherche des bornes et parkings autour…");
    const os = await osP;
    if (id === runId) render(build(dest, lux, chg, goo, os));
  } catch (e) { say(e.message || "Erreur", true); }
}
$("search").addEventListener("submit", e => {
  e.preventDefault();
  const q = $("dest").value.trim();
  if (!q) { $("dest").focus(); return; }
  run(geocode(q));
});
$("here").addEventListener("click", () => { $("dest").value = "Ma position"; run(here()); });
$("list").addEventListener("click", e => {
  if (e.target.closest("a")) return;
  const li = e.target.closest("li"); if (!li) return;
  li.setAttribute("aria-expanded", li.getAttribute("aria-expanded") === "true" ? "false" : "true");
});
$("list").addEventListener("keydown", e => { if ((e.key === "Enter" || e.key === " ") && e.target.matches("li")) { e.preventDefault(); e.target.click(); } });
document.querySelectorAll("[data-mode]").forEach(b => b.addEventListener("click", () => {
  state.mode = b.dataset.mode;
  document.querySelectorAll("[data-mode]").forEach(x => x.setAttribute("aria-pressed", x === b));
  if (state.dest) run(Promise.resolve(state.dest));
}));
document.querySelectorAll("[data-dur]").forEach(b => b.addEventListener("click", () => {
  state.dur = +b.dataset.dur;
  document.querySelectorAll("[data-dur]").forEach(x => x.setAttribute("aria-pressed", x === b));
  if (state.dest) run(Promise.resolve(state.dest));
}));

// dictée (Chrome Android)
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR) {
  const mic = $("mic"); mic.hidden = false; let rec = null;
  mic.addEventListener("click", () => {
    if (rec) { rec.stop(); return; }
    rec = new SR(); rec.lang = "fr-FR"; rec.interimResults = true;
    mic.setAttribute("aria-pressed", "true");
    rec.onresult = ev => { $("dest").value = Array.from(ev.results).map(r => r[0].transcript).join(""); };
    rec.onend = () => { mic.setAttribute("aria-pressed", "false"); const ok = $("dest").value.trim(); rec = null; if (ok) $("search").requestSubmit(); };
    rec.onerror = () => { say("Dictée indisponible, tape l'adresse.", true); };
    rec.start();
  });
}

// ---------- réglages
function drawFavs() {
  $("favs").innerHTML = S.favs.map((f, i) => `<button type="button" data-fav="${i}">${esc(f.name)}</button>`).join("");
  $("sFavs").innerHTML = S.favs.map((f, i) => `<div><span><b>${esc(f.name)}</b> · ${esc(f.addr)}</span><button type="button" data-del="${i}" aria-label="Supprimer ${esc(f.name)}">✕</button></div>`).join("");
}
$("favs").addEventListener("click", e => {
  const b = e.target.closest("[data-fav]"); if (!b) return;
  const f = S.favs[+b.dataset.fav]; $("dest").value = f.name; run(geocode(f.addr));
});
$("sFavs").addEventListener("click", e => {
  const b = e.target.closest("[data-del]"); if (!b) return;
  S.favs.splice(+b.dataset.del, 1); store.set(S); drawFavs();
});
$("fAdd").addEventListener("click", () => {
  const name = $("fName").value.trim(), addr = $("fAddr").value.trim();
  if (!name || !addr) return;
  S.favs.push({ name, addr }); store.set(S); $("fName").value = $("fAddr").value = ""; drawFavs();
});
$("openSettings").addEventListener("click", () => { $("sKey").value = S.key; $("sBadge").value = S.badge; $("settings").showModal(); });
$("settings").addEventListener("close", () => {
  S.key = $("sKey").value.trim(); S.badge = $("sBadge").value; store.set(S);
  if (state.dest) run(Promise.resolve(state.dest));
});
drawFavs();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
