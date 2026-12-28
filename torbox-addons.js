/* TorBox + Stremio/Nuvio addons engine for the test site.
   Shared by index.html and my-torbox/. Features ported from movies/torbox,
   restyled to the test design (black + milky white, big touch targets).
   No API key lives here: the user's TorBox key stays encrypted on their
   device / in their server vault; requests go through their own
   pass-through Worker (CORS only, stores nothing). */
(function () {
"use strict";
const API = "https://torbox-api.aminox-dag.workers.dev/v1/api";
const SB = "https://oudxovsweylsqzeymsfl.supabase.co", SBK = "sb_publishable_V7lGGayjkJAAZ_laJ8JEuw_17Kfjoun";
const store = {get(k){try{return JSON.parse(localStorage.getItem(k))}catch(e){return null}},
  set(k,v){try{localStorage.setItem(k,JSON.stringify(v));return true}catch(e){return false}},
  del(k){try{localStorage.removeItem(k)}catch(e){}}};
let syncText = "";
let onSync = null;
const scanCache = new Map(); /* addonUrl|type|catId -> metas (<=500) */
const scanInflight = new Map();
const searchCache = new Map();

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "className") n.className = v;
    else if (k.startsWith("on")) n[k] = v;
    else if (k in n) n[k] = v;
    else n.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) n.append(k);
  return n;
}
let toastT;
function toast(m) {
  let t = document.getElementById("tbxToast");
  if (!t) { t = el("div", {id: "tbxToast", role: "status"}); document.body.append(t); }
  t.textContent = m; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 4200);
}
const addonBase = u => u.replace(/\/manifest\.json.*$/, "");
const resNames = m => (m.resources || []).map(r => typeof r === "string" ? r : r.name);
async function fetchJSON(u) {
  const r = await fetch(u, {cache: "no-store"});
  if (!r.ok) { const e = Error("HTTP " + r.status); e.status = r.status; throw e; }
  return r.json();
}

function openTorboxLogin() {
  if (/\/my-torbox\//.test(location.pathname)) {
    const f = document.getElementById("serverAuth");
    if (f) { f.hidden = false;
      for (const id of ["setup", "unlock"]) { const n = document.getElementById(id); if (n) n.hidden = true; }
      f.scrollIntoView({behavior: "smooth", block: "center"});
      const em = document.getElementById("sbEmail"); if (em) setTimeout(() => em.focus(), 350);
      return; }
  }
  location.href = "my-torbox/?sb=1";
}
function renderSyncInto(n, txt) {
  if (!n) return;
  n.textContent = "";
  const span = document.createElement("span"); span.textContent = txt; n.append(span);
  if (txt && txt.startsWith("حساب TorBox غير")) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = "تسجيل دخول حساب TorBox";
    b.style.cssText = "display:block;width:100%;min-height:56px;margin-top:12px;border-radius:14px;border:0;background:#f7f2e9;color:#0a0a0a;font:inherit;font-size:17px;font-weight:800;cursor:pointer";
    b.onclick = openTorboxLogin;
    n.append(b);
  }
}
function setSync(txt) { syncText = txt; if (onSync) onSync(txt);
  document.querySelectorAll("[data-tbx-sync]").forEach(n => renderSyncInto(n, txt)); }

/* --- account-bound addon sync v2: each server account owns its list ---
   Server value: {v:2, items:[{url,manifest}], deleted:[url],
   backups:[{at, items:[...]}]} (legacy plain array still read).
   Invariants: a push re-reads the server and writes the UNION; the only
   way an entry leaves an account is an explicit confirmed delete by that
   account's owner (recorded in deleted[]). Failed reads/writes, stale
   tabs, logout, account switch, manifest failures and full localStorage
   can never shrink an account list. Local caches are keyed per account;
   installs while logged out wait in a pending pool and union-merge into
   the account on next login. Every change keeps up to 10 backups inside
   the account row itself for one-tap restore (union, never replace). */
let sbSession = store.get("tbx.sbSession");
let addonsOwner = store.get("tbx.addonsOwner") || (sbSession && sbSession.user_id) || null;
let pendingAddons = store.get("tbx.addons.pending");
if (pendingAddons === null) { const legacy = store.get("tbx.addons");
  if (Array.isArray(legacy)) { pendingAddons = legacy; store.set("tbx.addons.pending", legacy); } }
let serverBackups = [];
const acctKey = uid => "tbx.addons.acct." + uid;
const tombKey = uid => "tbx.addonsDeleted." + uid;
function tombstones(uid) { return (uid && store.get(tombKey(uid))) || []; }
let addons = (() => {
  const acct = addonsOwner ? store.get(acctKey(addonsOwner)) : null;
  if (Array.isArray(acct)) return acct;
  if (Array.isArray(pendingAddons)) return pendingAddons.slice();
  return null; /* never set on this origin */
})();
let sbAccess = null, sbAccessExp = 0, sbTokenP = null;
async function sbToken() {
  /* One refresh at a time, access token cached until near expiry, and a
     network failure never deletes the saved session: parallel refreshes
     with the same rotating refresh_token used to invalidate each other
     and wipe tbx.sbSession, making a signed-in user look logged out. */
  const stored = store.get("tbx.sbSession");
  if (stored && stored.refresh_token && (!sbSession || stored.refresh_token !== sbSession.refresh_token)) {
    sbSession = stored; sbAccess = null; sbAccessExp = 0;
  }
  if (!sbSession || !sbSession.refresh_token) return null;
  if (sbAccess && Date.now() < sbAccessExp - 60000) return sbAccess;
  if (sbTokenP) return sbTokenP;
  const refreshOnce = async () => {
    const cur = store.get("tbx.sbSession") || sbSession;
    const r = await fetch(SB + "/auth/v1/token?grant_type=refresh_token", {method: "POST",
      headers: {apikey: SBK, "Content-Type": "application/json"},
      body: JSON.stringify({refresh_token: cur.refresh_token})});
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      const fresh = store.get("tbx.sbSession");
      if (fresh && fresh.refresh_token && fresh.refresh_token !== cur.refresh_token) {
        sbSession = fresh; return refreshOnce();
      }
      if (r.status === 400 || r.status === 401) { sbSession = null; sbAccess = null; store.del("tbx.sbSession"); }
      return null;
    }
    sbSession = {refresh_token: j.refresh_token, user_id: j.user.id, email: j.user.email};
    store.set("tbx.sbSession", sbSession);
    sbAccess = j.access_token;
    sbAccessExp = Date.now() + (j.expires_in || 3600) * 1000;
    if (addonsOwner !== sbSession.user_id) { /* account switch: isolate caches */
      addonsOwner = sbSession.user_id; store.set("tbx.addonsOwner", addonsOwner);
      const acct = store.get(acctKey(addonsOwner));
      addons = Array.isArray(acct) ? acct : [];
      serverBackups = store.get("tbx.addonsBackups." + addonsOwner) || [];
    }
    return sbAccess;
  };
  sbTokenP = (async () => {
    try {
      if (navigator.locks && navigator.locks.request)
        return await navigator.locks.request("tbx-sb-refresh", refreshOnce);
      return await refreshOnce();
    } catch (e) { return null; }
    finally { sbTokenP = null; }
  })();
  return sbTokenP;
}
function slimManifest(m) {
  if (!m || typeof m !== "object") return m;
  const o = {};
  for (const k of ["id","name","version","description","logo","background","types","resources","catalogs","idPrefixes","behaviorHints"])
    if (m[k] !== undefined) o[k] = m[k];
  return o;
}
const slimList = list => (list || []).filter(a => a && a.url).map(a => ({url: a.url, manifest: slimManifest(a.manifest)}));
function saveList(key, list) {
  const slim = slimList(list);
  if (store.set(key, slim)) return true;
  const mini = slim.map(a => ({url: a.url, manifest: {id: a.manifest && a.manifest.id, name: a.manifest && a.manifest.name,
    version: a.manifest && a.manifest.version, types: a.manifest && a.manifest.types,
    resources: a.manifest && a.manifest.resources, catalogs: a.manifest && a.manifest.catalogs,
    idPrefixes: a.manifest && a.manifest.idPrefixes}}));
  if (store.set(key, mini)) return true;
  return store.set(key, slim.map(a => ({url: a.url, manifest: {id: a.manifest && a.manifest.id, name: a.manifest && a.manifest.name}})));
}
function saveAddons() {
  if (addonsOwner) return saveList(acctKey(addonsOwner), addons || []);
  pendingAddons = (addons || []).slice();
  return saveList("tbx.addons.pending", pendingAddons);
}
function savePending() { return saveList("tbx.addons.pending", pendingAddons || []); }
function unionAddons(a, b, deleted) {
  const del = new Set(deleted || []);
  const by = new Map();
  for (const x of [...(a || []), ...(b || [])]) {
    if (!x || !x.url || del.has(x.url)) continue;
    const prev = by.get(x.url);
    by.set(x.url, prev ? {...prev, ...x, manifest: x.manifest || prev.manifest} : x);
  }
  return [...by.values()];
}
function parseServerAddons(v) {
  if (Array.isArray(v)) return {items: v, deleted: [], backups: []};
  if (v && Array.isArray(v.items)) return {items: v.items,
    deleted: Array.isArray(v.deleted) ? v.deleted : [],
    backups: Array.isArray(v.backups) ? v.backups : []};
  if (v === null || v === undefined) return {items: [], deleted: [], backups: []};
  throw Error("bad addons format");
}
async function readServerAddons(token) {
  const r = await fetch(SB + "/rest/v1/torbox_vaults?select=addons&user_id=eq." + sbSession.user_id,
    {headers: {apikey: SBK, Authorization: "Bearer " + token}});
  if (!r.ok) throw Error("HTTP " + r.status);
  const rows = await r.json();
  if (!Array.isArray(rows)) throw Error("bad rows");
  if (!rows.length) return null; /* no vault row yet: never write */
  return parseServerAddons(rows[0].addons);
}
const urlSet = list => new Set((list || []).map(a => a.url));
function withBackup(server, merged) {
  const before = [...urlSet(server.items)].sort().join("|");
  const after = [...urlSet(merged)].sort().join("|");
  let backups = (server.backups || []).slice();
  if (before !== after && server.items.length) {
    backups = [{at: new Date().toISOString(), items: slimList(server.items)},
      ...backups.filter(b => [...urlSet(b.items)].sort().join("|") !== before)].slice(0, 10);
  }
  return backups;
}
async function syncPush(token, opts) {
  opts = opts || {};
  token = token || await sbToken();
  if (!token || !sbSession) { updateSyncStatus(); return false; }
  const uid = sbSession.user_id;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const server = await readServerAddons(token);
      if (server === null) { updateSyncStatus("novault"); return false; }
      const deleted = new Set([...(server.deleted || []), ...tombstones(uid)]);
      if (opts.deletedUrl) deleted.add(opts.deletedUrl);
      for (const u of opts.restoreUrls || []) deleted.delete(u);
      const localAcct = store.get(acctKey(uid)) || [];
      let merged = unionAddons(unionAddons(server.items, localAcct, [...deleted]),
        unionAddons(addons || [], pendingAddons || [], [...deleted]), [...deleted]);
      /* hard guard: nothing leaves the account except explicit deletes */
      const mergedUrls = urlSet(merged);
      const lost = server.items.filter(a => !mergedUrls.has(a.url) && !deleted.has(a.url));
      if (lost.length) throw Error("refusing to shrink account addons");
      if (server.items.length && !merged.length && !opts.deletedUrl) throw Error("refusing to empty account addons");
      const backups = withBackup(server, merged);
      addons = merged; saveAddons(); /* keep merged view even if the write fails */
      const r = await fetch(SB + "/rest/v1/torbox_vaults?user_id=eq." + uid, {method: "PATCH",
        headers: {apikey: SBK, Authorization: "Bearer " + token, "Content-Type": "application/json", Prefer: "return=minimal"},
        body: JSON.stringify({addons: {v: 2, items: slimList(merged), deleted: [...deleted], backups},
          updated_at: new Date().toISOString()})});
      if (!r.ok) throw Error("HTTP " + r.status);
      /* verify + heal a concurrent stale-tab write */
      const after = await readServerAddons(token).catch(() => null);
      if (after) {
        const afterUrls = urlSet(after.items);
        const missing = merged.filter(a => !afterUrls.has(a.url) && !deleted.has(a.url));
        serverBackups = after.backups || backups;
        if (missing.length && attempt === 0) { addons = merged; continue; }
        addons = unionAddons(after.items, merged, [...deleted]);
      } else { addons = merged; serverBackups = backups; }
      store.set(tombKey(uid), [...deleted]);
      store.set("tbx.addonsBackups." + uid, serverBackups);
      pendingAddons = []; savePending(); saveAddons();
      updateSyncStatus("linked");
      return true;
    }
    return false;
  } catch (e) {
    setSync("تعذّرت مزامنة الإضافات مع حسابك الآن؛ نسختك محفوظة ولن يُكتب شيء فوق حسابك، وستُدمج تلقائيًا عند نجاح الاتصال.");
    return false;
  }
}
async function syncPull() {
  const token = await sbToken();
  if (!token) { updateSyncStatus(); return false; }
  try {
    const server = await readServerAddons(token);
    if (server === null) { updateSyncStatus("novault"); return false; }
    const uid = sbSession.user_id;
    const deleted = new Set([...(server.deleted || []), ...tombstones(uid)]);
    const merged = unionAddons(unionAddons(server.items, store.get(acctKey(uid)) || [], [...deleted]),
      unionAddons(addons || [], pendingAddons || [], [...deleted]), [...deleted]);
    addons = merged; serverBackups = server.backups || [];
    store.set("tbx.addonsBackups." + uid, serverBackups);
    saveAddons();
    const serverUrls = urlSet(server.items);
    if (merged.some(a => !serverUrls.has(a.url)) || (pendingAddons || []).length) await syncPush(token);
    else { pendingAddons = []; savePending(); }
    updateSyncStatus("linked");
    return true;
  } catch (e) {
    setSync("تعذّرت مزامنة الإضافات مع حسابك الآن؛ نسختك على الجهاز محفوظة وإضافات حسابك كما هي.");
    return false;
  }
}
function updateSyncStatus(state) {
  const n = (addons || []).length, p = (pendingAddons || []).length;
  if (state === "linked" && sbSession)
    setSync("إضافاتك (" + n + ") مرتبطة بحساب TorBox الخادمي (" + (sbSession.email || "") + ") ومحفوظة فيه؛ ما تنحذف بالمزامنة أو الخروج أو تغيير الجهاز، ولا ينقص منها شيء إلا حذف صريح منك.");
  else if (state === "novault")
    setSync("حساب TorBox ما عنده خزنة بعد؛ إضافاتك (" + n + ") معلّقة على الجهاز وستُرتبط بحساب TorBox فور إنشاء الخزنة وتسجيل الدخول.");
  else if (sbSession)
    setSync("إضافاتك مرتبطة بحساب TorBox الخادمي (" + (sbSession.email || "") + ")؛ جارٍ المزامنة…");
  else
    setSync("حساب TorBox غير مسجّل دخول هنا: إضافاتك (" + n + ") معلّقة على هذا الجهاز فقط ولم تُربط بحساب TorBox بعد. حساب TorBox منفصل عن حساب المفضلة. سجّل دخولك بالزر تحت عشان ترتبط بحسابك وما تنحذف أبدًا.");
}
async function installAddon(url, quiet) {
  url = String(url || "").trim().replace(/^stremio:\/\//, "https://");
  if (!/^https:\/\//i.test(url)) throw Error("الصق رابط https ينتهي بـ manifest.json");
  if (!/manifest\.json($|\?)/.test(url)) url = url.replace(/\/?$/, "/manifest.json");
  const m = await fetchJSON(url);
  if (!m || !m.name || !m.resources) throw Error("هذا الرابط ليس إضافة Stremio صالحة");
  const token = await sbToken();
  if (token && sbSession) {
    const uid = sbSession.user_id;
    store.set(tombKey(uid), tombstones(uid).filter(u => u !== url));
    addons = unionAddons(addons || [], [{url, manifest: m}]);
    saveAddons();
    await syncPush(token, {restoreUrls: [url]});
  } else {
    pendingAddons = unionAddons(pendingAddons || [], [{url, manifest: m}]);
    savePending();
    addons = unionAddons(addons || [], [{url, manifest: m}]);
    updateSyncStatus();
    if (!quiet) toast("ثُبّتت " + m.name + " كمعلّقة على الجهاز؛ سجّل دخولك لربطها بحسابك");
    scanCache.clear(); searchCache.clear();
    return m;
  }
  if (!quiet) toast("تم تثبيت " + m.name + " وربطها بحسابك");
  scanCache.clear(); searchCache.clear();
  return m;
}
async function updateAddons(manual) {
  let changed = 0;
  for (const a of addons || []) {
    try {
      const m = await fetchJSON(a.url);
      if (m && m.name && JSON.stringify(m) !== JSON.stringify(a.manifest)) { a.manifest = m; changed++; }
    } catch (e) {} /* manifest failure keeps the addon, always */
  }
  if (changed) { saveAddons(); await syncPush(); }
  if (manual) toast(changed ? "تم تحديث " + changed + " إضافة" : "إضافاتك محدّثة");
  return changed;
}
async function deleteAddon(a) {
  const name = (a.manifest && a.manifest.name) || a.url;
  const token = await sbToken();
  if (token && sbSession) {
    if (!confirm("حذف «" + name + "» من حسابك نهائيًا؟ هذا هو الطريق الوحيد لنقص إضافات حسابك.")) return false;
    const uid = sbSession.user_id;
    const tomb = tombstones(uid);
    if (!tomb.includes(a.url)) { tomb.push(a.url); store.set(tombKey(uid), tomb); }
    addons = (addons || []).filter(x => x.url !== a.url);
    saveAddons();
    await syncPush(token, {deletedUrl: a.url});
  } else {
    if (!confirm("إزالة «" + name + "» من هذا الجهاز فقط؟ نسخة حساب TorBox الخادمي تبقى كما هي ولا تنحذف.")) return false;
    pendingAddons = (pendingAddons || []).filter(x => x.url !== a.url);
    savePending();
    addons = (addons || []).filter(x => x.url !== a.url);
    if (addonsOwner) saveAddons();
  }
  scanCache.clear(); searchCache.clear();
  return true;
}
async function restoreBackup(i) {
  const b = serverBackups[i];
  if (!b || !Array.isArray(b.items)) return false;
  const token = await sbToken();
  if (!token) { toast("سجّل دخولك بحسابك أولًا لاسترجاع نسخة من حسابك"); return false; }
  const uid = sbSession.user_id;
  const urls = b.items.map(a => a.url);
  store.set(tombKey(uid), tombstones(uid).filter(u => !urls.includes(u)));
  addons = unionAddons(addons || [], b.items);
  saveAddons();
  const ok = await syncPush(token, {restoreUrls: urls});
  toast(ok ? "تم استرجاع النسخة ودمجها في حسابك دون حذف أي إضافة حالية" : "تعذّر الاسترجاع الآن؛ إضافاتك كما هي");
  scanCache.clear(); searchCache.clear();
  return ok;
}
function backupSection() {
  const wrap = el("div", {className: "tbx-backups"});
  const list = serverBackups && serverBackups.length ? serverBackups
    : (addonsOwner ? (store.get("tbx.addonsBackups." + addonsOwner) || []) : []);
  if (!list.length) return wrap;
  wrap.append(el("p", {className: "tbx-note", textContent: "نسخ احتياطية محفوظة داخل حسابك (الاسترجاع يدمج ولا يحذف الحالي):"}));
  list.forEach((b, i) => {
    const when = b.at ? new Date(b.at).toLocaleString("ar", {dateStyle: "medium", timeStyle: "short"}) : "";
    wrap.append(el("div", {className: "tbx-addonrow"},
      el("div", {className: "tbx-addoninfo"},
        el("b", {textContent: "نسخة " + (b.items ? b.items.length : 0) + " إضافة"}),
        el("small", {textContent: when})),
      el("button", {type: "button", className: "tbx-btn", textContent: "استرجاع",
        onclick: async ev => { ev.currentTarget.disabled = true; await restoreBackup(i); }})));
  });
  return wrap;
}

/* ---------- catalogs & search ---------- */
function allCatalogs() {
  return (addons || []).flatMap(a => (a.manifest.catalogs || [])
    .filter(c => !(c.extraRequired || []).length && !(c.extra || []).some(e => e.isRequired))
    .map(c => ({addon: a, cat: c})));
}
async function scanCatalog(addon, cat) {
  const key = addon.url + "|" + cat.type + "|" + cat.id;
  if (scanCache.has(key)) return scanCache.get(key);
  if (scanInflight.has(key)) return scanInflight.get(key);
  const job = scanCatalogRun(addon, cat, key);
  scanInflight.set(key, job);
  try { return await job; } finally { scanInflight.delete(key); }
}
async function scanCatalogRun(addon, cat, key) {
  const base = addonBase(addon.url) + "/catalog/" + cat.type + "/" + encodeURIComponent(cat.id);
  const found = [];
  for (let skip = 0; skip < 500; skip += 100) {
    const j = await fetchJSON(base + (skip ? "/skip=" + skip : "") + ".json").catch(() => null);
    const metas = (j && j.metas) || [];
    if (!metas.length) break;
    found.push(...metas);
    if (metas.length < 100) break;
  }
  const capped = found.slice(0, 500);
  scanCache.set(key, capped);
  return capped;
}
async function searchAddons(q) {
  q = String(q || "").trim();
  if (!q) return [];
  const sig = q.toLowerCase() + "|" + (addons || []).map(a => a.url).join(",");
  if (searchCache.has(sig)) return searchCache.get(sig);
  const searchable = c => (c.extraSupported || []).includes("search") || (c.extra || []).some(e => e.name === "search");
  /* one searchable catalog per addon+type is enough to prove existence;
     non-searchable catalogs are scanned via the shared cache */
  const seenCat = new Set();
  const targets = (addons || []).flatMap(a => (a.manifest.catalogs || []).map(c => ({addon: a, cat: c})))
    .filter(({addon, cat}) => {
      if (!searchable(cat)) return true;
      const k = addon.url + "|" + cat.type;
      if (seenCat.has(k)) return false; seenCat.add(k); return true;
    });
  const ql = q.toLowerCase();
  const res = await Promise.allSettled(targets.map(async ({addon, cat}) => {
    const base = addonBase(addon.url) + "/catalog/" + cat.type + "/" + encodeURIComponent(cat.id);
    if (searchable(cat)) {
      try {
        const j = await fetchJSON(base + "/search=" + encodeURIComponent(q) + ".json");
        if ((j.metas || []).length) return j.metas.map(m => ({addon, m}));
      } catch (e) {}
    }
    const metas = await scanCatalog(addon, cat);
    const qn = ql.replace(/[^a-z0-9]/g, "");
    const qw = [...new Set(ql.split(/[^a-z0-9]+/).filter(w => w.length > 2))];
    return metas.filter(m => {
      const n = (m.name || "").toLowerCase();
      if (n.includes(ql) || n.replace(/[^a-z0-9]/g, "").includes(qn)) return true;
      if (!qw.length) return false;
      const nw = new Set(n.split(/[^a-z0-9]+/));
      return qw.filter(w => nw.has(w)).length / qw.length >= 0.8;
    }).map(m => ({addon, m}));
  }));
  const items = res.flatMap(r => r.status === "fulfilled" ? r.value : []);
  const seen = new Set();
  const uniq = items.filter(({addon, m}) => { const k = addon.url + "|" + m.type + "|" + m.id; if (seen.has(k)) return false; seen.add(k); return true; });
  searchCache.set(sig, uniq);
  return uniq;
}

/* ---------- cards & rows ---------- */
function card(addon, m) {
  const img = el("img", {src: m.poster || "", alt: "", loading: "lazy", referrerPolicy: "no-referrer"});
  img.onerror = () => { img.remove(); };
  const typeB = m.type === "series" ? "مسلسل" : (m.type === "movie" ? "فيلم" : "");
  const k4B = /\b(4k|2160p?)\b/i.test(m.name || "") ? "4K" : "";
  return el("button", {type: "button", className: "tbx-card", onclick: () => openItem(addon, m)},
    el("span", {className: "tbx-poster"}, img, el("span", {className: "tbx-initial", textContent: (m.name || "?").trim().charAt(0)}),
      k4B ? el("span", {className: "tbx-badge tbx-badge-k4", textContent: k4B}) : null,
      typeB ? el("span", {className: "tbx-badge tbx-badge-type", textContent: typeB}) : null),
    el("span", {className: "tbx-ct", textContent: m.name || "", dir: "auto"}),
    el("span", {className: "tbx-cm", textContent: [m.releaseInfo || m.year || "", m.imdbRating ? "★ " + m.imdbRating : "", addon.manifest.name].filter(Boolean).join("  ")}));
}
function renderRows(container) {
  if (!container) return;
  const cats = allCatalogs();
  container.replaceChildren();
  if (!cats.length) {
    container.append(el("p", {className: "tbx-note",
      textContent: (addons && addons.length)
        ? "إضافاتك المثبتة ما عندها كتالوجات للعرض؛ البحث فوق يشملها إذا كانت تدعم البحث."
        : "ما عندك إضافات بعد. ثبّت إضافة برابط manifest.json من الأعلى، وبتظهر كتالوجاتها هنا."}));
    return;
  }
  for (const {addon, cat} of cats.slice(0, 8)) {
    const sec = el("section", {className: "tbx-rowsec"},
      el("h2", {className: "tbx-rowh", textContent: addon.manifest.name + " · " + (cat.name || cat.id) + " (" + (cat.type === "series" ? "مسلسلات" : "أفلام") + ")"}));
    const sc = el("div", {className: "tbx-scroller"}, el("p", {className: "tbx-note", textContent: "جارٍ التحميل…"}));
    sec.append(sc); container.append(sec);
    fetchJSON(addonBase(addon.url) + "/catalog/" + cat.type + "/" + encodeURIComponent(cat.id) + ".json")
      .then(j => {
        const metas = j.metas || [];
        if (!metas.length) { sc.replaceChildren(el("p", {className: "tbx-note", textContent: "هذا الكتالوج فارغ."})); return; }
        sc.replaceChildren(...metas.slice(0, 30).map(m => card(addon, m)));
      })
      .catch(() => sc.replaceChildren(el("p", {className: "tbx-note", textContent: "تعذّر تحميل هذا الكتالوج."})));
  }
}
function renderInstalled(container, afterChange) {
  if (!container) return;
  if (!(addons || []).length) {
    container.replaceChildren(el("p", {className: "tbx-note", textContent: "لا توجد إضافات مثبتة بعد."}), backupSection());
    return;
  }
  container.replaceChildren(...addons.map(a =>
    el("div", {className: "tbx-addonrow"},
      el("div", {className: "tbx-addoninfo"},
        el("b", {textContent: a.manifest.name}),
        el("small", {textContent: (a.manifest.version ? "v" + a.manifest.version + " · " : "") + resNames(a.manifest).join(" · ")})),
      el("button", {type: "button", className: "tbx-btn tbx-danger", textContent: "حذف",
        onclick: async ev => { ev.currentTarget.disabled = true; await deleteAddon(a);
          renderInstalled(container, afterChange); if (afterChange) afterChange(); }}))), backupSection());
}

/* ---------- streams ---------- */
function streamQuality(st) {
  const t = ((st.name || "") + " " + (st.title || st.description || "")).toLowerCase();
  if (/2160|4k|uhd/.test(t)) return "4K";
  if (/1440|2k/.test(t)) return "1440p";
  if (/1080/.test(t)) return "1080p";
  if (/720/.test(t)) return "720p";
  if (/480|576/.test(t)) return "480p";
  if (/360|240/.test(t)) return "360p";
  return "أخرى";
}
function openExternal(url, title, pkg) {
  if (/Android/i.test(navigator.userAgent)) {
    const scheme = /^http:/i.test(url) ? "http" : "https";
    location.href = "intent:" + url.replace(/^https?:/, "") +
      "#Intent;scheme=" + scheme + ";package=" + pkg + ";type=video/*;S.title=" + encodeURIComponent(title || "") + ";end";
  } else window.open(url, "_blank", "noopener");
}
function deviceDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("tbx.device", 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("vault")) r.result.createObjectStore("vault"); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function rememberedKey() {
  try {
    const db = await deviceDb();
    const v = await new Promise((res, rej) => {
      const tx = db.transaction("vault", "readonly"), rq = tx.objectStore("vault").get("api-key");
      let val = null; rq.onsuccess = () => val = rq.result || null;
      tx.oncomplete = () => { db.close(); res(val); }; tx.onerror = () => rej(tx.error);
    });
    if (!v) return "";
    const un = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
    return new TextDecoder().decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: un(v.i)}, v.k, un(v.d)));
  } catch (e) { return ""; }
}
let inlineVideo=null, inlineRestore=null;
function stopInline(){ if(inlineVideo){ try{inlineVideo.pause(); inlineVideo.removeAttribute("src"); inlineVideo.load();}catch(e){} inlineVideo=null; } }
function closeInline(){ stopInline(); if(inlineRestore){ const r=inlineRestore; inlineRestore=null; r(); } }
function playInline(url, title, actionsBox){
  stopInline();
  const cover=document.getElementById("sceneCover");
  const dlg=document.getElementById("tbxItem");
  let slot=null, restore=null;
  if(cover && (!dlg || !dlg.open)){
    if(!cover.dataset.posterHtml) cover.dataset.posterHtml=cover.innerHTML;
    slot=cover; restore=()=>{ cover.innerHTML=cover.dataset.posterHtml||""; };
  } else if(dlg && dlg.open){
    slot=dlg.querySelector(".tbx-dcover");
    if(slot){ if(!slot.dataset.posterHtml) slot.dataset.posterHtml=slot.innerHTML;
      restore=()=>{ slot.innerHTML=slot.dataset.posterHtml||""; }; }
  }
  if(!slot){ toast("تعذّر فتح المشغّل هنا"); return false; }
  inlineRestore=restore;
  const v=el("video",{className:"tbx-video",controls:true,autoplay:true,playsInline:true,preload:"auto",src:url});
  v.setAttribute("playsinline","");
  const close=el("button",{type:"button",className:"tbx-vclose","aria-label":"إغلاق المشغّل والرجوع للصورة",textContent:"✕",onclick:closeInline});
  const fail=el("p",{className:"tbx-note tbx-vfail",hidden:true,textContent:"ما اشتغل هذا المصدر داخل الصفحة (الصيغة أو الحجب). جرّب QuantumMPV أو VLC تحت."});
  slot.replaceChildren(el("div",{className:"tbx-vwrap"},v,close),fail);
  inlineVideo=v;
  v.addEventListener("error",()=>{ fail.hidden=false; },{once:true});
  v.play().catch(()=>{});
  slot.scrollIntoView({behavior:"smooth",block:"start"});
  return true;
}
document.addEventListener("visibilitychange",()=>{ if(document.hidden && inlineVideo) inlineVideo.pause(); });
async function playStream(st, title, actionsBox) {
  const url=st.url||st.externalUrl;
  if (url) {
    playInline(url,title,actionsBox);
    actionsBox.hidden=false;
    actionsBox.replaceChildren(
      el("div",{className:"tbx-actions tbx-ext"},
        el("button",{type:"button",className:"tbx-btn",textContent:"QuantumMPV ↗",onclick:()=>openExternal(url,title,"com.quantummpv.app")}),
        el("button",{type:"button",className:"tbx-btn",textContent:"VLC ↗",onclick:()=>openExternal(url,title,"org.videolan.vlc")})));
    return;
  }
  if (st.infoHash) {
    const key = await rememberedKey();
    if (!key) {
      actionsBox.hidden = false;
      actionsBox.replaceChildren(
        el("p", {className: "tbx-note", textContent: "هذا المصدر تورنت ويحتاج دخول حساب TorBox مع «تذكرني»."}),
        el("div", {className: "tbx-actions"},
          el("button", {type: "button", className: "tbx-btn tbx-pri", textContent: "تسجيل دخول حساب TorBox", onclick: () => openTorboxLogin()})));
      return;
    }
    const magnet = "magnet:?xt=urn:btih:" + st.infoHash + "&dn=" + encodeURIComponent((st.behaviorHints && st.behaviorHints.filename) || title || "");
    const f = new FormData(); f.append("magnet", magnet); f.append("as_queued", false);
    toast("جارٍ الإضافة إلى TorBox…");
    try {
      const r = await fetch(API + "/torrents/createtorrent", {method: "POST", headers: {Authorization: "Bearer " + key}, body: f});
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.success === false) throw Error(j.detail || j.error || "رفض TorBox الطلب");
      toast("أُضيف إلى TorBox — تلقاه في صفحة حسابك");
    } catch (e) { toast(e.message || "تعذّرت الإضافة"); }
    return;
  }
  toast("هذا المصدر غير مدعوم هنا");
}
function streamMeta(st){
  const raw=[st.name,st.title,st.description,(st.behaviorHints&&st.behaviorHints.filename)].filter(Boolean).join(" ");
  const size=(raw.match(/\b\d+(?:\.\d+)?\s*(?:GB|MB|GiB|MiB)\b/i)||[])[0]||"";
  const codec=/hevc|x265/i.test(raw)?"HEVC":(/x264|h\.?264/i.test(raw)?"H.264":"");
  let file=(st.behaviorHints&&st.behaviorHints.filename)||String(st.title||st.description||st.name||"مصدر").split("\n")[0];
  file=file.replace(/\[[^\]]*\]/g,"").trim();
  const short=file.length>64?file.slice(0,38)+"…"+file.slice(-22):file;
  return {size,codec,file,short};
}
/* Render quality chips + full stream list (never truncated) into box. */
function renderStreams(box, streams, title) {
  let quality = "all";
  const chips = el("div", {className: "tbx-chips"});
  const list = el("div", {className: "tbx-streams"});
  const actions = el("div", {hidden: true});
  box.replaceChildren(chips, actions, list);
  const draw = () => {
    const counts = {};
    for (const st of streams) counts[st.q] = (counts[st.q] || 0) + 1;
    const order = ["all", "4K", "1440p", "1080p", "720p", "480p", "360p", "أخرى"];
    chips.replaceChildren(...order.filter(q => q === "all" || counts[q]).map(q =>
      el("button", {type: "button", "aria-pressed": String(quality === q),
        textContent: (q === "all" ? "كل الجودات" : q) + " (" + (q === "all" ? streams.length : counts[q]) + ")",
        onclick: () => { quality = q; draw(); }})));
    const shown = quality === "all" ? streams : streams.filter(st => st.q === quality);
    list.replaceChildren(...shown.map(st => {
      const m=streamMeta(st);
      const top=[st.q,m.codec,m.size].filter(Boolean).join(" · ");
      return el("button",{type:"button",className:"tbx-stream",title:m.file,onclick:(e)=>{list.querySelectorAll(".tbx-stream.on").forEach(n=>n.classList.remove("on"));e.currentTarget.classList.add("on");playStream(st,title,actions)}},
        el("span",{className:"tbx-play","aria-hidden":"true"}),
        el("span",{className:"tbx-smain"},
          el("b",{textContent:top}),
          el("small",{textContent:m.short,dir:"auto"}),
          el("small",{className:"tbx-prov",textContent:st.provider||""})));
    }));
  };
  draw();
}
function streamProviders(type, ids) {
  return (addons || []).filter(a => resNames(a.manifest).includes("stream")
    && (!(a.manifest.types || []).length || (a.manifest.types || []).includes(type)
      || (a.manifest.types || []).includes(type + "s"))
    && (!(a.manifest.idPrefixes || []).length
      || ids.some(x => a.manifest.idPrefixes.some(p => x.startsWith(p)))));
}
/* Fetch streams for ids. earlyStop (badge probe): sequential, stop at the
   first response that proves a source exists. Full mode: everything, no cap. */
async function fetchStreams(type, ids, earlyStop) {
  const providers = streamProviders(type, ids);
  const out = {streams: [], failed: 0, rateLimited: false, providers: providers.length, requests: 0};
  if (!providers.length) return out;
  const seenS = new Set();
  const add = (a, j) => {
    for (const st of (j.streams || [])) {
      const k = st.url || st.infoHash || st.externalUrl || (st.name + "|" + (st.title || ""));
      if (seenS.has(k)) continue; seenS.add(k);
      out.streams.push(Object.assign({}, st, {provider: a.manifest.name, q: streamQuality(st)}));
    }
  };
  const one = async (a, x) => {
    out.requests++;
    try { add(a, await fetchJSON(addonBase(a.url) + "/stream/" + type + "/" + encodeURIComponent(x) + ".json")); }
    catch (e) { out.failed++; if (e && e.status === 429) out.rateLimited = true; }
  };
  if (earlyStop) {
    for (const a of providers) for (const x of ids) {
      await one(a, x);
      if (out.streams.length || out.rateLimited) return out;
    }
    return out;
  }
  const jobs = [];
  for (const a of providers) for (const x of ids) jobs.push(one(a, x));
  await Promise.all(jobs);
  return out;
}
async function loadStreamsInto(box, type, id, title) {
  box.replaceChildren(el("p", {className: "tbx-note", textContent: "جارٍ جلب المصادر من إضافاتك…"}));
  const ids = [...new Set((Array.isArray(id) ? id : [id]).map(String))];
  const res = await fetchStreams(type, ids, false);
  if (!res.providers) {
    box.replaceChildren(el("p", {className: "tbx-note",
      textContent: "لا توجد إضافة مصادر مثبتة لهذا النوع. ثبّت إضافة stream مثل Torrentio برابط manifest.json من قسم «الإضافات»."}));
    return res;
  }
  if (!res.streams.length) {
    box.replaceChildren(el("p", {className: "tbx-note", textContent: "لا توجد مصادر متاحة من الإضافات المثبتة لهذا العنوان."}));
    return res;
  }
  renderStreams(box, res.streams, title);
  return res;
}

/* ---------- item dialog (detail + sources) ---------- */
let dlg = null;
function ensureDialog() {
  if (dlg) return dlg;
  dlg = el("dialog", {id: "tbxItem", className: "tbx-dialog"});
  document.body.append(dlg);
  return dlg;
}
async function openItem(addon, m) {
  const d = ensureDialog();
  const poster = m.poster ? el("img", {className: "tbx-dposter", src: m.poster, alt: "", referrerPolicy: "no-referrer"}) : null;
  if (poster) poster.onerror = () => poster.remove();
  const desc = el("p", {className: "tbx-note", textContent: m.description || ""});
  const eps = el("select", {className: "tbx-input", hidden: true, "aria-label": "اختر الحلقة"});
  const streamsBox = el("div", {className: "tbx-srcbox"});
  d.replaceChildren(
    el("div", {className: "tbx-dh"},
      el("h2", {textContent: m.name || "", dir: "auto"}),
      el("button", {type: "button", className: "tbx-btn", "aria-label": "إغلاق", textContent: "✕", onclick: () => { closeInline(); d.close(); }})),
    el("div", {className: "tbx-dtop"}, el("div",{className:"tbx-dcover"},poster),
      el("div", {},
        el("p", {className: "tbx-note", textContent: [m.releaseInfo || m.year || "", m.imdbRating ? "★ " + m.imdbRating : "", addon.manifest.name].filter(Boolean).join("  ")}),
        desc)),
    eps, streamsBox);
  if (!d.open) d.showModal();
  let meta = m;
  try {
    const ma = (addons || []).find(a => resNames(a.manifest).includes("meta") && (a.manifest.types || []).includes(m.type));
    if (ma) {
      const j = await fetchJSON(addonBase(ma.url) + "/meta/" + m.type + "/" + encodeURIComponent(m.id) + ".json");
      if (j.meta) meta = j.meta;
    }
  } catch (e) {}
  desc.textContent = meta.description || m.description || "";
  const vids = meta.videos || [];
  if (m.type === "series" && vids.length) {
    eps.hidden = false;
    eps.replaceChildren(...vids.map(v => el("option", {value: v.id,
      textContent: "S" + (v.season != null ? v.season : "?") + " E" + (v.episode != null ? v.episode : "?") + " " + (v.title || v.name || "")})));
    eps.onchange = () => loadStreamsInto(streamsBox, m.type, eps.value, m.name || "");
    loadStreamsInto(streamsBox, m.type, eps.value, m.name || "");
  } else loadStreamsInto(streamsBox, m.type, m.id, m.name || "");
}

/* ---------- sources for a test scene (match by title in addons) ---------- */
const normTitle = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const titleWords = s => [...new Set(String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2))];
function sceneScore(scene, m) {
  const want = normTitle(scene.title), got = normTitle(m.name);
  if (!want || !got) return 0;
  let score = 0;
  if (got === want) score = 100;
  else if (got.includes(want) || want.includes(got)) score = 82;
  else {
    const wt = titleWords(scene.title), gt = new Set(titleWords(m.name));
    const hit = wt.filter(w => gt.has(w)).length;
    if (wt.length && hit / wt.length >= 0.8) score = 55 + 25 * (hit / wt.length);
  }
  if (!score) return 0;
  const nameL = String(m.name || "").toLowerCase();
  const rel = String(m.releaseInfo || m.year || "");
  const gotYear = (nameL.match(/\b(19|20)\d{2}\b/) || rel.match(/\b(19|20)\d{2}\b/) || [])[0];
  if (scene.year && gotYear) score += String(gotYear) === String(scene.year) ? 15 : -45;
  const studio = scene.studio && scene.studio.name;
  if (studio && titleWords(studio).some(w => nameL.includes(w))) score += 10;
  for (const p of (scene.perfs || []).slice(0, 3)) {
    const parts = titleWords(p.name);
    if (parts.length && parts.every(w => nameL.includes(w))) score += 6;
  }
  return score;
}
async function loadSceneSources(scene, box) {
  if (!scene || !box) return;
  box.replaceChildren(el("p", {className: "tbx-note", textContent: "جارٍ البحث عن هذا الفيلم في إضافاتك…"}));
  try { if (readyP) await readyP; } catch (e) {}
  if (!(addons || []).length) {
    const logged = !!store.get("tbx.sbSession");
    box.replaceChildren(
      el("p", {className: "tbx-note", textContent: logged
        ? "ما عندك إضافات مثبتة بعد. ثبّت إضافة مصادر من قسم «الإضافات» عشان تظهر مصادر TorBox هنا."
        : "مصادر TorBox تحتاج تسجيل دخول حساب TorBox الخادمي وإضافة مصادر مثبتة. سجّل دخولك عشان ترتبط إضافاتك بحسابك وتظهر مصادرها هنا."}),
      logged ? null : el("div", {className: "tbx-actions"},
        el("button", {type: "button", className: "tbx-btn tbx-pri", textContent: "تسجيل دخول حساب TorBox",
          onclick: () => openTorboxLogin()})));
    return;
  }
  try {
    const queries = [scene.title];
    if (scene.studio && scene.studio.name) queries.push(scene.studio.name + " " + scene.title);
    const perf = (scene.perfs || [])[0];
    if (perf && perf.name) queries.push(perf.name + " " + scene.title);
    if (scene.year) queries.push(scene.title + " " + scene.year);
    const batches = await Promise.all([...new Set(queries)].map(q => searchAddons(q).catch(() => [])));
    const byKey = new Map();
    for (const it of batches.flat()) {
      const k = it.addon.url + "|" + it.m.type + "|" + it.m.id;
      if (!byKey.has(k)) byKey.set(k, it);
    }
    const scored = [...byKey.values()]
      .map(it => ({...it, score: sceneScore(scene, it.m)}))
      .filter(it => it.score >= 60)
      .sort((a, b) => b.score - a.score);
    if (!scored.length) {
      box.replaceChildren(
        el("p", {className: "tbx-note",
          textContent: "ما لقيت هذا الفيلم في كتالوجات إضافاتك بعد البحث بالعنوان والاستوديو والمؤدية والسنة. أزرار Filester وFileditch و«تشغيل هنا» فوق تبقى كما هي."}),
        el("div", {className: "tbx-actions"},
          el("button", {type: "button", className: "tbx-btn", textContent: "إعادة البحث في الإضافات",
            onclick: () => { searchCache.clear(); scanCache.clear(); loadSceneSources(scene, box); }})));
      return;
    }
    const top = scored[0].score;
    const picks = scored.filter(it => it.score >= top - 10).slice(0, 3);
    const ids = [...new Set(picks.map(it => String(it.m.id)))];
    const names = [...new Set(picks.map(it => it.m.name).filter(Boolean))];
    const head = el("p", {className: "tbx-note tbx-shead",
      textContent: "اضغط أي مصدر ويشتغل فوق بدل الصورة."});
    const inner = el("div", {});
    box.replaceChildren(head, inner);
    const res = await loadStreamsInto(inner, picks[0].m.type || "movie", ids, scene.title);
    if (res && res.streams.length) setBadgeCache(scene, true, res.streams.some(isCachedStream));
    else if (res && res.providers && !res.failed) setBadgeCache(scene, false, false);
  } catch (e) {
    box.replaceChildren(
      el("p", {className: "tbx-note", textContent: "تعذّر جلب مصادر TorBox الآن. حاول مرة ثانية."}),
      el("div", {className: "tbx-actions"},
        el("button", {type: "button", className: "tbx-btn", textContent: "إعادة المحاولة",
          onclick: () => loadSceneSources(scene, box)})));
  }
}


/* ---------- TorBox badge on scene cards: visible-only probe + cache ----------
   Only cards actually on screen are probed (IntersectionObserver + dwell),
   max 2 at a time, queued ones are dropped if the card scrolls away.
   Positive cache 7 days, negative 1 day, keyed by scene + addon-set
   fingerprint. Network failure / 429 is never cached as "no source";
   429 pauses probing with backoff. */
const BADGE_KEY = "tbx.badge.v1";
const BADGE_POS_MS = 7 * 24 * 3600 * 1000, BADGE_NEG_MS = 24 * 3600 * 1000;
const isCachedStream = st => /\[\+TB\]|\+TB\b/i.test([st.name, st.title, st.description].filter(Boolean).join(" "));
function addonsFingerprint() {
  const urls = (addons || []).map(a => a.url).sort().join("\n");
  let h = 5381;
  for (let i = 0; i < urls.length; i++) h = ((h << 5) + h + urls.charCodeAt(i)) >>> 0;
  return h.toString(36) + "." + (addons || []).length;
}
const badgeSceneKey = scene => scene && scene.id ? "id:" + scene.id
  : "t:" + normTitle(scene && scene.title) + "|" + normTitle(scene && scene.studio && scene.studio.name);
function badgeCacheRead() {
  const c = store.get(BADGE_KEY);
  if (!c || c.fp !== addonsFingerprint() || !c.e) return {fp: addonsFingerprint(), e: {}};
  return c;
}
function badgeState(scene) {
  if (!scene || !(addons || []).length) return null;
  const ent = badgeCacheRead().e[badgeSceneKey(scene)];
  if (!ent) return null;
  if (Date.now() - ent.t > (ent.h ? BADGE_POS_MS : BADGE_NEG_MS)) return null;
  return {has: !!ent.h, cached: !!ent.c};
}
function setBadgeCache(scene, has, cached) {
  if (!scene || !(addons || []).length) return;
  const c = badgeCacheRead();
  c.e[badgeSceneKey(scene)] = {h: has ? 1 : 0, c: cached ? 1 : 0, t: Date.now()};
  const keys = Object.keys(c.e);
  if (keys.length > 2000) keys.sort((a, b) => c.e[a].t - c.e[b].t)
    .slice(0, keys.length - 2000).forEach(k => delete c.e[k]);
  store.set(BADGE_KEY, c);
  applyBadgeToCards(scene);
}
function badgeHTML(scene) {
  const st = badgeState(scene);
  if (!st || !st.has) return "";
  return '<span class="obadge tbxb' + (st.cached ? " tbready" : "") + '" title="'
    + (st.cached ? "مصدر TorBox مخزّن جاهز" : "فيه مصدر TorBox") + '">TorBox</span>';
}
function applyBadgeToCards(scene) {
  if (!scene || !scene.id) return;
  document.querySelectorAll('.card[data-act="scene"][data-id="' + String(scene.id).replace(/["\\]/g, "\\$&") + '"] .iw')
    .forEach(iw => {
      const old = iw.querySelector(".tbxb"); if (old) old.remove();
      const html = badgeHTML(scene);
      if (html) iw.insertAdjacentHTML("beforeend", html);
    });
}
/* Light catalog search for the probe: sequential per catalog (no burst),
   searchable catalogs first by title, scan fallback reuses the shared
   scan cache so later films filter locally. */
async function probeSearch(scene) {
  const targets = (addons || []).flatMap(a => (a.manifest.catalogs || []).map(c => ({addon: a, cat: c})));
  const searchable = c => (c.extraSupported || []).includes("search") || (c.extra || []).some(e => e.name === "search");
  const out = {items: [], failed: 0, rateLimited: false, requests: 0};
  const seen = new Set();
  const push = (addon, metas) => {
    for (const m of metas || []) {
      const k = addon.url + "|" + m.type + "|" + m.id;
      if (!seen.has(k)) { seen.add(k); out.items.push({addon, m}); }
    }
  };
  const queries = [scene.title];
  if (scene.studio && scene.studio.name) queries.push(scene.studio.name + " " + scene.title);
  for (let qi = 0; qi < queries.length; qi++) {
    const q = queries[qi];
    for (const {addon, cat} of targets) {
      const base = addonBase(addon.url) + "/catalog/" + cat.type + "/" + encodeURIComponent(cat.id);
      if (searchable(cat)) {
        out.requests++;
        try {
          const j = await fetchJSON(base + "/search=" + encodeURIComponent(q) + ".json");
          if ((j.metas || []).length) { push(addon, j.metas); continue; }
        } catch (e) {
          out.failed++; if (e && e.status === 429) { out.rateLimited = true; return out; }
          continue;
        }
      }
      if (qi > 0) continue; /* second query: searchable catalogs only */
      const before = scanCache.size;
      const metas = await scanCatalog(addon, cat).catch(() => null);
      if (metas === null) { out.failed++; continue; }
      if (scanCache.size > before) out.requests++; /* scan pages, first time only */
      const ql = String(scene.title || "").toLowerCase();
      const qn = normTitle(scene.title);
      const qw = titleWords(scene.title);
      push(addon, metas.filter(m => {
        const n = (m.name || "").toLowerCase();
        if (n.includes(ql) || normTitle(m.name).includes(qn)) return true;
        if (!qw.length) return false;
        const nw = new Set(n.split(/[^a-z0-9]+/));
        return qw.filter(w => nw.has(w)).length / qw.length >= 0.8;
      }));
    }
    /* stop after first query if it already produced a scored match */
    if (out.items.some(it => sceneScore(scene, it.m) >= 60)) break;
  }
  return out;
}
let badgePausedUntil = 0, badgeBackoffMs = 60000;
async function probeScene(scene) {
  if (readyP) { try { await readyP; } catch (e) {} }
  if (!(addons || []).length) return null;
  if (!streamProviders("movie", ["tt0", "x"]).length
      && !(addons || []).some(a => resNames(a.manifest).includes("stream"))) return null;
  const found = await probeSearch(scene);
  if (found.rateLimited) throw Object.assign(Error("429"), {status: 429});
  const scored = found.items
    .map(it => ({...it, score: sceneScore(scene, it.m)}))
    .filter(it => it.score >= 60)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) {
    if (!found.failed) setBadgeCache(scene, false, false);
    return {has: false, requests: found.requests};
  }
  const top = scored[0].score;
  const picks = scored.filter(it => it.score >= top - 10).slice(0, 3);
  const ids = [...new Set(picks.map(it => String(it.m.id)))];
  const res = await fetchStreams(picks[0].m.type || "movie", ids, true);
  if (res.rateLimited) throw Object.assign(Error("429"), {status: 429});
  if (res.streams.length) {
    const cached = res.streams.some(isCachedStream);
    setBadgeCache(scene, true, cached);
    return {has: true, cached, requests: found.requests + res.requests};
  }
  if (res.providers && !res.failed && !found.failed) setBadgeCache(scene, false, false);
  return {has: false, requests: found.requests + res.requests};
}
/* queue + observer */
let badgeGetScene = null, badgeIO = null, badgeMO = null;
const badgeQueue = [], badgeQueued = new Set(), badgeVisible = new Set(), badgeTimers = new Map();
let badgeRunning = 0, badgeWakeT = null;
const BADGE_MAX_PARALLEL = 2, BADGE_DWELL_MS = 350;
function badgePump() {
  if (badgeRunning >= BADGE_MAX_PARALLEL || !badgeQueue.length) return;
  const wait = badgePausedUntil - Date.now();
  if (wait > 0) {
    if (!badgeWakeT) badgeWakeT = setTimeout(() => { badgeWakeT = null; badgePump(); }, wait + 50);
    return;
  }
  const id = badgeQueue.shift();
  badgeQueued.delete(id);
  if (!badgeVisible.has(id)) { badgePump(); return; } /* scrolled away: skip */
  const scene = badgeGetScene && badgeGetScene(id);
  if (!scene || badgeState(scene)) { badgePump(); return; }
  badgeRunning++;
  probeScene(scene).catch(e => {
    if (e && e.status === 429) {
      if (Date.now() >= badgePausedUntil) {
        badgePausedUntil = Date.now() + badgeBackoffMs;
        badgeBackoffMs = Math.min(badgeBackoffMs * 2, 10 * 60000);
      }
    } else {
      badgePausedUntil = Date.now() + 15000; /* quiet pause, nothing cached */
    }
  }).finally(() => {
    badgeRunning--;
    setTimeout(badgePump, 150);
  });
  badgePump();
}
function badgeEnqueue(id) {
  if (badgeQueued.has(id)) return;
  const scene = badgeGetScene && badgeGetScene(id);
  if (!scene || badgeState(scene)) return;
  badgeQueued.add(id); badgeQueue.push(id); badgePump();
}
function badgeScanCards() {
  document.querySelectorAll('.card[data-act="scene"][data-id]').forEach(card => {
    const id = card.dataset.id;
    const scene = badgeGetScene && badgeGetScene(id);
    if (scene) applyBadgeToCards(scene);
    if (badgeIO && !card.dataset.tbxObs) { card.dataset.tbxObs = "1"; badgeIO.observe(card); }
  });
}
let badgeScanT = null;
function watchBadges(getScene) {
  badgeGetScene = getScene;
  if (badgeIO) { badgeScanCards(); return; }
  badgeIO = new IntersectionObserver(entries => {
    for (const en of entries) {
      const id = en.target.dataset.id;
      if (en.isIntersecting) {
        badgeVisible.add(id);
        if (!badgeTimers.has(id)) badgeTimers.set(id, setTimeout(() => {
          badgeTimers.delete(id);
          if (badgeVisible.has(id)) badgeEnqueue(id);
        }, BADGE_DWELL_MS));
      } else {
        badgeVisible.delete(id);
        const t = badgeTimers.get(id);
        if (t) { clearTimeout(t); badgeTimers.delete(id); }
        const qi = badgeQueue.indexOf(id);
        if (qi >= 0) { badgeQueue.splice(qi, 1); badgeQueued.delete(id); }
      }
    }
  }, {rootMargin: "200px 0px", threshold: 0.01});
  badgeMO = new MutationObserver(() => {
    if (badgeScanT) return;
    badgeScanT = setTimeout(() => { badgeScanT = null; badgeScanCards(); }, 120);
  });
  badgeMO.observe(document.body, {childList: true, subtree: true});
  badgeScanCards();
}
function refreshBadges() {
  badgeScanCards();
  badgeVisible.forEach(id => badgeEnqueue(id));
}
function badgeDebug() {
  return {queue: badgeQueue.length, running: badgeRunning, visible: badgeVisible.size,
    pausedMs: Math.max(0, badgePausedUntil - Date.now()),
    cached: Object.keys(badgeCacheRead().e).length};
}

/* ---------- search results section ---------- */
let lastSearchSig = "";
async function searchInto(q, container) {
  if (!container) return;
  q = String(q || "").trim();
  const sig = q + "|" + (addons || []).length;
  if (!q) { container.replaceChildren(); lastSearchSig = ""; return; }
  if (sig === lastSearchSig && container.children.length) return;
  lastSearchSig = sig;
  container.replaceChildren(
    el("h2", {className: "tbx-sech", textContent: "نتائج الإضافات"}),
    el("p", {className: "tbx-note", textContent: "جارٍ البحث في إضافاتك…"}));
  const items = await searchAddons(q).catch(() => []);
  if (sig !== lastSearchSig) return;
  if (!items.length) {
    container.replaceChildren(
      el("h2", {className: "tbx-sech", textContent: "نتائج الإضافات"}),
      el("p", {className: "tbx-note", textContent: (addons || []).length
        ? "لا توجد نتائج من إضافاتك عن «" + q + "»."
        : "ما عندك إضافات بعد؛ ثبّتها من قسم «الإضافات» وبيشملها البحث هنا."}));
    return;
  }
  container.replaceChildren(
    el("h2", {className: "tbx-sech", textContent: "نتائج الإضافات (" + items.length + ")"}),
    el("div", {className: "tbx-grid"}, ...items.map(({addon, m}) => card(addon, m))));
}

/* ---------- addons page mount (install form + installed + rows) ---------- */
function mountAddonsPage(root) {
  root = root || document;
  const syncEl = root.querySelector("[data-tbx-sync]");
  if (syncEl && syncText) renderSyncInto(syncEl, syncText);
  const rowsEl = root.querySelector("[data-tbx-rows]");
  const instEl = root.querySelector("[data-tbx-installed]");
  const refresh = () => { renderInstalled(instEl, refresh); renderRows(rowsEl); };
  const form = root.querySelector("[data-tbx-install]");
  if (form && !form.dataset.bound) {
    form.dataset.bound = "1";
    form.onsubmit = async e => {
      e.preventDefault();
      const input = form.querySelector("input"), btn = e.submitter;
      if (btn) btn.disabled = true;
      try { await installAddon(input.value); input.value = ""; refresh(); }
      catch (x) { toast("تعذّر التثبيت: " + x.message); }
      finally { if (btn) btn.disabled = false; }
    };
  }
  const upd = root.querySelector("[data-tbx-update]");
  if (upd && !upd.dataset.bound) {
    upd.dataset.bound = "1";
    upd.onclick = async () => { upd.disabled = true; await updateAddons(true); refresh(); upd.disabled = false; };
  }
  refresh();
  if (readyP) readyP.then(() => { const se = root.querySelector("[data-tbx-sync]"); if (se && syncText) renderSyncInto(se, syncText); refresh(); });
}

/* ---------- styles (test design) ---------- */
const CSS = `
.tbx-note{color:#a8a29a;font-size:13.5px;line-height:1.7;margin:10px 0}
.tbx-sech{font-size:19px;font-weight:800;margin:28px 0 14px;display:flex;align-items:center;gap:12px}
.tbx-sech::after{content:"";flex:1;height:1px;background:rgba(244,239,230,.14)}
.tbx-btn{min-height:52px;padding:0 20px;border-radius:14px;border:1px solid rgba(244,239,230,.14);background:#171716;color:#f4efe6;font:inherit;font-weight:800;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px}
.tbx-btn:active{transform:scale(.98)}.tbx-btn:disabled{opacity:.45}
.tbx-pri{background:#f7f2e9;border-color:#f7f2e9;color:#0a0a0a}
.tbx-danger{color:#e9dcc9}
.tbx-input{width:100%;min-height:54px;padding:0 16px;border-radius:14px;border:1px solid rgba(244,239,230,.14);background:#111110;color:#f4efe6;font:inherit;outline:0}
.tbx-input:focus{border-color:#f4efe6}
.tbx-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}
@media(min-width:640px){.tbx-grid{grid-template-columns:repeat(3,1fr)}}
@media(min-width:960px){.tbx-grid{grid-template-columns:repeat(4,1fr)}}
.tbx-card{position:relative;background:#111110;border:1px solid rgba(244,239,230,.14);border-radius:22px;padding:0;overflow:hidden;text-align:start;cursor:pointer;color:#f4efe6;font:inherit;display:flex;flex-direction:column;min-width:0;box-shadow:0 14px 30px -18px rgba(0,0,0,.9);transition:border-color .2s,transform .2s}
@media(hover:hover){.tbx-card:hover{border-color:rgba(244,239,230,.38);transform:translateY(-3px)}}
.tbx-badge{position:absolute;z-index:2;display:inline-flex;align-items:center;min-height:28px;padding:3px 11px;border-radius:999px;font-size:11px;font-weight:900;background:rgba(5,5,5,.78);color:#f4efe6;border:1px solid rgba(244,239,230,.34)}
.tbx-badge-k4{top:10px;inset-inline-start:10px;background:#f7f2e9;color:#0a0a0a;border-color:#f7f2e9}
.tbx-badge-type{top:10px;inset-inline-end:10px}
.tbx-card:active{transform:scale(.99)}
.tbx-poster{position:relative;display:block;aspect-ratio:2/3;background:#1f1f1d;overflow:hidden}
.tbx-poster img{width:100%;height:100%;object-fit:cover;display:block;position:relative;z-index:1}
.tbx-initial{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:40px;font-weight:800;color:#948d83}
.tbx-ct{position:absolute;inset-inline:0;bottom:0;z-index:2;font-weight:750;font-size:13.5px;line-height:1.35;padding:44px 12px 30px;color:#f7f2e9;background:linear-gradient(to top,rgba(0,0,0,.86) 34%,rgba(0,0,0,.45) 68%,transparent);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-shadow:0 1px 6px rgba(0,0,0,.8)}
.tbx-cm{position:absolute;inset-inline:0;bottom:0;z-index:2;color:#d8d2c6;font-size:12px;padding:0 12px 11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-shadow:0 1px 6px rgba(0,0,0,.8)}
.tbx-rowh{font-size:17px;font-weight:800;margin:24px 0 12px}
.tbx-scroller{display:flex;gap:12px;overflow-x:auto;padding-bottom:10px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.tbx-scroller::-webkit-scrollbar{display:none}
.tbx-scroller .tbx-card{flex:0 0 168px}
@media(min-width:640px){.tbx-scroller .tbx-card{flex-basis:190px}}
.tbx-addonrow{display:flex;gap:10px;align-items:center;justify-content:space-between;background:#111110;border:1px solid rgba(244,239,230,.14);border-radius:16px;padding:12px 14px;margin-top:10px}
.tbx-addoninfo{min-width:0}.tbx-addoninfo b{display:block;overflow-wrap:anywhere}
.tbx-addoninfo small{color:#a8a29a;display:block;margin-top:2px}
.tbx-chips{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0 10px}
.tbx-chips button{min-height:38px;padding:0 13px;font-size:13px;border-radius:999px;border:1px solid rgba(244,239,230,.14);background:#111110;color:#f4efe6;font:inherit;font-weight:800;cursor:pointer}
.tbx-chips button[aria-pressed="true"]{background:#f7f2e9;border-color:#f7f2e9;color:#0a0a0a}
.tbx-streams{display:flex;flex-direction:column;gap:7px;max-height:52vh;overflow:auto;padding-bottom:4px}
.tbx-stream{display:flex;gap:11px;align-items:center;min-height:58px;padding:9px 12px;border-radius:14px;border:0;background:#111114;color:#f5f5f7;font:inherit;text-align:start;cursor:pointer}
.tbx-play{flex:none;width:38px;height:38px;border-radius:50%;background:#e8b34d;color:#110c02;display:flex;align-items:center;justify-content:center}
.tbx-play::before{content:"";margin-inline-start:3px;border-style:solid;border-width:6px 0 6px 10px;border-color:transparent transparent transparent currentColor}
.tbx-srcbox{margin-top:16px;border:1.5px dashed rgba(50,213,131,.65);border-radius:20px;padding:6px 14px 14px;background:linear-gradient(180deg,rgba(50,213,131,.05),rgba(50,213,131,.015) 55%,transparent);box-shadow:0 0 0 1px rgba(50,213,131,.06),0 10px 34px -18px rgba(50,213,131,.45)}
.tbx-stream{border:1px solid rgba(255,255,255,.05)}
.tbx-stream.on{border-color:rgba(50,213,131,.8);background:rgba(50,213,131,.09)}
.tbx-stream.on .tbx-play{background:#32d583;color:#04150c}
.tbx-chips button[aria-pressed="true"]{background:#32d583;border-color:#32d583;color:#04150c}
.tbx-smain{min-width:0;display:flex;flex-direction:column;gap:1px}.tbx-smain b{font-size:14px}.tbx-smain small{color:#a0a0ab;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.tbx-prov{opacity:.75}
.tbx-shead{margin:4px 0 2px;font-size:13px}
.tbx-vwrap{position:relative;background:#000;border-radius:0 0 14px 14px;overflow:hidden}
.tbx-video{display:block;width:100%;aspect-ratio:16/9;background:#000}
.tbx-vclose{position:absolute;top:10px;inset-inline-end:10px;width:44px;height:44px;border:0;border-radius:50%;background:rgba(0,0,0,.68);color:#fff;font-size:17px;cursor:pointer;z-index:2}
.tbx-vfail{padding:8px 14px;margin:0}
.tbx-dcover{flex:none;width:104px}.tbx-dcover .tbx-vwrap{border-radius:14px}.tbx-dcover .tbx-video{aspect-ratio:2/3;object-fit:contain}
.tbx-stream:active{border-color:#f4efe6}
.tbx-actions{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 10px}
.tbx-actions .tbx-btn{flex:1;min-height:48px;font-size:14px}
.tbx-ext .tbx-btn{min-height:44px;font-size:13.5px;background:#111114}
dialog.tbx-dialog{border:1px solid rgba(244,239,230,.14);background:#111110;color:#f4efe6;border-radius:22px;max-width:min(640px,94vw);width:100%;max-height:88svh;overflow:auto;padding:18px}
dialog.tbx-dialog::backdrop{background:rgba(0,0,0,.74)}
.tbx-dh{display:flex;justify-content:space-between;align-items:center;gap:12px}
.tbx-dh h2{font-size:20px;font-weight:800;margin:0;overflow-wrap:anywhere}
.tbx-dh .tbx-btn{width:48px;height:48px;min-height:48px;padding:0;flex:none}
.tbx-dtop{display:flex;gap:14px;margin-top:12px;align-items:flex-start}
.tbx-dposter{width:104px;aspect-ratio:2/3;object-fit:cover;border-radius:14px;background:#1f1f1d;flex:none}
#tbxToast{position:fixed;inset-inline:16px;bottom:104px;margin:auto;width:fit-content;max-width:92vw;z-index:210;background:#f7f2e9;color:#0a0a0a;border-radius:14px;padding:13px 20px;text-align:center;font-weight:800;box-shadow:0 8px 30px rgba(0,0,0,.5)}
`;
function injectCSS() {
  if (document.getElementById("tbx-css")) return;
  const s = el("style", {id: "tbx-css", textContent: CSS});
  document.head.append(s);
}

/* ---------- init ---------- */
let readyP = null;
function init(opts) {
  injectCSS();
  if (opts && opts.onSync) onSync = opts.onSync;
  if (readyP) return readyP;
  readyP = (async () => {
    await syncPull();
    if (addons === null) {
      addons = [];
      try { await installAddon("https://v3-cinemeta.strem.io/manifest.json", true); } catch (e) {}
    }
    updateAddons(false);
    return addons;
  })();
  return readyP;
}

window.TBX = {
  init, toast, searchInto, searchAddons, renderRows, renderInstalled, syncPull,
  watchBadges, refreshBadges, badgeHTML, badgeDebug,
  mountAddonsPage, loadSceneSources, openItem, installAddon, updateAddons, deleteAddon, restoreBackup, updateSyncStatus,
  get addons() { return addons || []; },
  get syncText() { return syncText; }
};
})();
