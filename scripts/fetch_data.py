#!/usr/bin/env python3
"""Fetch live open data for Parkwatt and write compact JSON into site/data/.

Sources:
- Ville de Luxembourg parkings (CC BY 4.0): https://feed.vdl.lu/circulation/parking/feed.json
- Chargy charging stations, Luxembourg (CC0): data.public.lu KML, refreshed every 5 min
"""
import json, os, re, sys, time, urllib.request
import xml.etree.ElementTree as ET

OUT = sys.argv[1] if len(sys.argv) > 1 else "site/data"
os.makedirs(OUT, exist_ok=True)
UA = {"User-Agent": "parkwatt-data/1.0 (personal app)"}

def get(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()

def write(name, obj):
    with open(os.path.join(OUT, name), "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))

now = int(time.time())
status = {"generated": now, "sources": {}}

# ---- Luxembourg city parkings
try:
    raw = json.loads(get("https://feed.vdl.lu/circulation/parking/feed.json"))
    out = []
    for p in (raw.get("parking") or {}).values():
        loc = p.get("localisation") or {}
        try:
            lat, lon = float(loc.get("latitude")), float(loc.get("longitude"))
        except (TypeError, ValueError):
            continue
        nom = p.get("nominal") or {}
        srv = p.get("service") or {}
        tarif = ((p.get("paiement") or {}).get("tarif") or {}).get("fr") or ""
        def num(v):
            try: return int(v)
            except (TypeError, ValueError): return None
        out.append({
            "id": "vdl-%s" % p.get("id"), "name": p.get("titre"), "lat": lat, "lon": lon,
            "total": num(p.get("total")), "free": num(p.get("actuel")),
            "trend": num(p.get("tendance")) or 0,
            "open": bool(num(p.get("ouvert"))), "full": bool(num(p.get("complet"))),
            "broken": bool(num(p.get("panne"))),
            "ecars": num(nom.get("e-cars")), "wc": bool(num(srv.get("wc"))),
            "price": re.sub(r"<[^>]+>", " ", tarif).strip()[:300],
            "district": loc.get("quartier"),
        })
    write("lux-parkings.json", {"updated": raw.get("last_build_date"), "fetched": now, "items": out})
    status["sources"]["vdl"] = {"ok": True, "count": len(out)}
except Exception as e:
    status["sources"]["vdl"] = {"ok": False, "error": str(e)[:200]}

# ---- Chargy (KML)
def local(tag):
    return tag.rsplit("}", 1)[-1]

try:
    kml = get("https://data.public.lu/fr/datasets/r/22f9d77a-5138-4b02-b315-15f306b77034")
    root = ET.fromstring(kml)
    marks = [el for el in root.iter() if local(el.tag) == "Placemark"]
    # keep a small raw sample so the format can be checked from the repo
    sample = [ET.tostring(m, encoding="unicode")[:3000] for m in marks[:3]]
    with open(os.path.join(OUT, "chargy-sample.txt"), "w", encoding="utf-8") as f:
        f.write("\n\n".join(sample))
    items = []
    for m in marks:
        name, addr, coords, conns = None, "", None, []
        for el in m.iter():
            t = local(el.tag)
            if t == "name" and name is None: name = (el.text or "").strip()
            elif t == "address": addr = (el.text or "").strip()
            elif t == "coordinates" and coords is None: coords = (el.text or "").strip()
            elif t == "Data" and el.get("name") == "chargingdevice":
                for v in el:
                    if local(v.tag) == "value":
                        try: conns += json.loads(v.text or "{}").get("connectors") or []
                        except ValueError: pass
        if not coords: continue
        try:
            lon, lat = [float(x) for x in coords.split()[0].split(",")[:2]]
        except ValueError:
            continue
        st = [str(c.get("description") or "").upper() for c in conns]
        items.append({"name": name, "addr": addr, "lat": lat, "lon": lon,
                      "total": len(conns), "free": sum(s == "AVAILABLE" for s in st),
                      "busy": sum(s in ("CHARGING", "OCCUPIED", "RESERVED", "SUSPENDEDEV", "SUSPENDEDEVSE", "FINISHING", "PREPARING") for s in st),
                      "out": sum(s in ("OUTOFORDER", "FAULTED", "UNAVAILABLE", "OUT_OF_ORDER", "INOPERATIVE", "UNKNOWN") for s in st),
                      "kw": max([float(c.get("maxchspeed") or 0) for c in conns] or [0])})
    write("chargy.json", {"fetched": now, "items": items})
    status["sources"]["chargy"] = {"ok": True, "count": len(items)}
except Exception as e:
    status["sources"]["chargy"] = {"ok": False, "error": str(e)[:200]}


# ---- Trèves : parkings SWT (places libres, mises à jour toutes les 15 min par SWT)
# La page publique https://www.swt.de/seite/aktuell-freie-parkplatze-auf-einen-blick charge ses données
# par deux « server actions » Next.js. Leurs identifiants changent à chaque mise à jour du site SWT :
# on les retrouve donc à chaque fois dans les scripts de la page.
SWT_PAGE = "https://www.swt.de/seite/aktuell-freie-parkplatze-auf-einen-blick"
SWT_UA = {"User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 parkwatt",
          "Accept-Language": "de-DE,de;q=0.9"}
step = "page"

def swt_get(url, timeout=25):
    with urllib.request.urlopen(urllib.request.Request(url, headers=SWT_UA), timeout=timeout) as r:
        return r.read()

def swt_action(action_id, args):
    req = urllib.request.Request(SWT_PAGE, data=json.dumps(args).encode(), method="POST", headers=dict(SWT_UA, **{
        "Next-Action": action_id, "Accept": "text/x-component", "Content-Type": "text/plain;charset=UTF-8"}))
    with urllib.request.urlopen(req, timeout=25) as r:
        body = r.read().decode("utf-8", "replace")
    for line in body.splitlines():
        if line.startswith("1:"):
            return json.loads(line[2:])
    raise ValueError("réponse SWT inattendue")

try:
    html = swt_get(SWT_PAGE).decode("utf-8", "replace")
    step = "scripts"
    chunks = sorted(set(re.findall(r'/_next/static/chunks/[\w\-.]+\.js', html)))
    ids = {}
    for c in chunks:
        js = swt_get("https://www.swt.de" + c).decode("utf-8", "replace")
        for aid, name in re.findall(r'createServerReference\)\("([0-9a-f]{20,})"[^)]*?"(getParkhausAuslastung|getParkhaus)"\)', js):
            ids[name] = aid
        if len(ids) == 2: break
    step = "actions %s" % sorted(ids)
    occ = swt_action(ids["getParkhausAuslastung"], [])["data"]
    meta = swt_action(ids["getParkhaus"], [{}]).get("docs", [])
    by_key = {(d.get("rahmendaten") or {}).get("schluessel"): d for d in meta}
    out = []
    for p in occ.get("parkhaus", []):
        d = by_key.get(p.get("phname")) or {}
        try:
            lat, lon = float(d.get("xKoordinate")), float(d.get("yKoordinate"))
        except (TypeError, ValueError):
            continue
        info = {a.get("name"): a.get("value") for a in ((d.get("betrDat") or {}).get("allgemein") or [])}
        out.append({"id": "swt-%s" % p.get("phname"), "name": d.get("name") or p.get("phname"),
                    "addr": " ".join(filter(None, [d.get("strasse"), d.get("plz"), d.get("ort")])),
                    "lat": lat, "lon": lon, "total": p.get("shortmax"), "free": p.get("shortfree"),
                    "open": p.get("phstate") == 1, "price": info.get("Tarife") or "", "height": info.get("Einfahrtshöhe") or ""})
    write("trier-parkings.json", {"updated": "%s %s" % (occ.get("datum"), occ.get("uhrzeit")), "fetched": now, "items": out})
    status["sources"]["swt"] = {"ok": True, "count": len(out)}
except Exception as e:
    status["sources"]["swt"] = {"ok": False, "step": step, "error": str(e)[:200]}

write("status.json", status)
print(json.dumps(status))
