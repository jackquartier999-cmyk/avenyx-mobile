// AVENYX OS · version téléphone. HTML, CSS et JS natifs, sans framework ni dépendance.
// Le jeton du dépôt de données est déchiffré avec le mot de passe (WebCrypto), puis gardé en sessionStorage uniquement.
// Toutes les données passent par l'API GitHub (api.github.com, CORS) sur le dépôt privé avenyx-data.
import { openAccess } from "./access.js";

const $ = selector => document.querySelector(selector);
const Format = 1;
const Branch = "main";
const BlobCache = "avenyx-donnees-v1";
const Local = "https://avenyx.local/";
const screens = ["login", "home", "viewer", "create", "track", "company", "settings"];
const SiteVersion = "0.9.1";
let session = null;
let data = null;          // {companies: Map, portfolios: Map, requests: [], newer, offline}
let poll = null;
let refreshing = null;
let loads = 0;
let loadedAt = 0;

// ---------- Session ----------
function loadSession() {
  try { session = JSON.parse(sessionStorage.getItem("avenyx-session")); } catch { session = null; }
  if (!session || !session.token || !session.account) session = null;
}
function logout(message = "") {
  sessionStorage.removeItem("avenyx-session");
  session = null; data = null;
  go("login");
  setNotice($("#login-status"), message, true);
}

// ---------- GitHub ----------
async function gh(path, {method = "GET", body, raw = false} = {}) {
  const headers = {Authorization: "Bearer " + session.token, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"};
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch("https://api.github.com/repos/" + session.repository + "/" + path, {method, headers, cache: "no-store", body: body ? JSON.stringify(body) : undefined});
  if (response.status === 401) { logout("Accès expiré : reconnecte-toi. Si le problème continue, préviens Dylan (jeton à renouveler)."); throw new Error("Accès refusé."); }
  return response;
}
async function cache() { return "caches" in self ? caches.open(BlobCache) : null; }
// Blobs Git : contenu immuable repéré par son empreinte, donc mis en cache sans risque (portfolios consultés hors ligne).
async function blob(sha) {
  const store = await cache(), key = Local + "blob/" + sha;
  const hit = store && await store.match(key);
  if (hit) return hit;
  const response = await gh("git/blobs/" + sha, {raw: true});
  if (!response.ok) throw new Error("Lecture impossible (" + response.status + ").");
  const bytes = await response.arrayBuffer();
  if (store) {
    await store.put(key, new Response(bytes));
    const keys = await store.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - 120))) if (old.url.includes("/blob/")) await store.delete(old);
  }
  return new Response(bytes);
}
async function json(sha) { return JSON.parse(await (await blob(sha)).text()); }
async function tree() {
  const store = await cache(), key = Local + "tree/" + session.account;
  try {
    const response = await gh("git/trees/" + Branch + "?recursive=1");
    if (response.status === 404 || response.status === 409) return {files: new Map(), offline: false};
    if (!response.ok) throw new Error("Lecture du dépôt impossible (" + response.status + ").");
    const body = await response.json();
    const prefix = session.account + "/";
    const files = body.tree.filter(node => node.type === "blob" && node.path.startsWith(prefix)).map(node => [node.path.slice(prefix.length), node.sha]);
    if (store) await store.put(key, new Response(JSON.stringify(files)));
    return {files: new Map(files), offline: false};
  } catch (error) {
    const hit = store && await store.match(key);
    if (!hit || error.message === "Accès refusé.") throw error;
    return {files: new Map(await hit.json()), offline: true};
  }
}
async function limited(items, worker, size = 8) {
  const results = []; let index = 0;
  await Promise.all(Array.from({length: Math.min(size, items.length)}, async () => {
    while (index < items.length) { const i = index++; try { results[i] = await worker(items[i]); } catch { results[i] = null; } }
  }));
  return results;
}
function utf8Base64(text) {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// ---------- Données ----------
async function load() {
  const {files, offline} = await tree();
  const result = {companies: new Map(), portfolios: new Map(), requests: [], newer: 0, offline, files};
  const companyFiles = [], metaFiles = [], requestFiles = [];
  for (const [path, sha] of files) {
    let m;
    if ((m = /^companies\/([A-Za-z0-9_-]{1,64})\.json$/.exec(path))) companyFiles.push([m[1], sha]);
    else if ((m = /^portfolios\/([A-Za-z0-9_-]{1,64})\/meta\.json$/.exec(path))) metaFiles.push([m[1], sha]);
    else if ((m = /^requests\/([A-Za-z0-9_-]{1,64})\.json$/.exec(path))) requestFiles.push([m[1], sha]);
  }
  const companies = await limited(companyFiles, ([, sha]) => json(sha));
  companies.forEach(company => {
    if (!company) return;
    if (company.format > Format) { result.newer++; return; }
    if (company.format === Format) result.companies.set(company.id, company);
  });
  const metas = await limited(metaFiles, ([, sha]) => json(sha));
  metas.forEach((meta, i) => {
    if (!meta) return;
    if (meta.format > Format) { result.newer++; return; }
    if (meta.format !== Format) return;
    const id = metaFiles[i][0];
    meta.htmlSha = files.get("portfolios/" + id + "/portfolio.html");
    meta.pdfSha = files.get("portfolios/" + id + "/portfolio.pdf");
    if (meta.htmlSha) result.portfolios.set(id, meta);
  });
  // Demandes récentes : en attente, en cours ou en échec (les réussies apparaissent comme portfolios).
  const requests = await limited(requestFiles, async ([id, sha]) => {
    const request = await json(sha);
    const statusSha = files.get("requests/" + id + ".status.json");
    request.status = statusSha ? await json(statusSha) : {state: "queued"};
    return request;
  });
  const day = Date.now() - 24 * 3600 * 1000;
  result.requests = requests.filter(r => r && r.status.state !== "done" && Date.parse(r.created || 0) > day)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
  return result;
}
async function refresh(force = false) {
  if (!session) return;
  if (refreshing && !force) return refreshing;
  setNotice($("#home-status"), data ? "" : "Chargement de tes entreprises…");
  // Seul le dernier chargement lancé s'applique : un chargement plus ancien ne fait jamais réapparaître un élément supprimé.
  const generation = ++loads;
  refreshing = load().then(result => {
    if (generation !== loads) return;
    data = result; loadedAt = Date.now();
    $("#offline").hidden = !result.offline;
    setNotice($("#home-status"), result.newer ? result.newer + " élément(s) créés par une version plus récente d’AVENYX OS : recharge l’application pour les voir." : "");
    renderHome();
  }).catch(error => { if (generation === loads) setNotice($("#home-status"), error.message, true); })
    .finally(() => { if (generation === loads) refreshing = null; });
  return refreshing;
}

// ---------- Rendu ----------
function setNotice(element, text, error = false) { element.textContent = text || ""; element.classList.toggle("error", !!error); }
function node(tag, props = {}, children = []) {
  const element = Object.assign(document.createElement(tag), props);
  for (const child of [].concat(children)) if (child != null) element.append(child);
  return element;
}
function dateText(value) {
  const time = Date.parse(value || "");
  return Number.isNaN(time) ? "" : new Date(time).toLocaleDateString("fr-FR", {day: "numeric", month: "short", year: "numeric"});
}
function normalize(text) { return String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase(); }
// Compteurs animés : seul le texte change, sur 0,7 s.
function countTo(element, value) {
  const from = Number(element.dataset.value || 0);
  element.dataset.value = value;
  if (from === value || document.documentElement.dataset.motion === "reduced" || matchMedia("(prefers-reduced-motion: reduce)").matches) { element.textContent = value; return; }
  const start = performance.now(), length = 700;
  const step = now => {
    const t = Math.min(1, (now - start) / length), eased = 1 - Math.pow(1 - t, 3);
    element.textContent = Math.round(from + (value - from) * eased);
    if (t < 1 && element.dataset.value === String(value)) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function renderHud() {
  const hour = new Date().getHours(), name = session ? (session.account === "Clement" ? "Clément" : session.account) : "";
  $("#hud-greeting").textContent = (hour >= 18 || hour < 5 ? "Bonsoir " : "Bonjour ") + name;
  $("#hud-date").textContent = new Date().toLocaleDateString("fr-FR", {weekday: "short", day: "2-digit", month: "short"}).replace(/\./g, "");
  if (!data) return;
  const running = data.requests.filter(r => r.status.state !== "failed").length;
  countTo($("#stat-companies"), data.companies.size);
  countTo($("#stat-portfolios"), data.portfolios.size);
  countTo($("#stat-running"), running);
  // Pastille sur l'icône de l'application installée : nombre de créations en cours.
  try { if (navigator.setAppBadge) { if (running) navigator.setAppBadge(running).catch(() => {}); else navigator.clearAppBadge().catch(() => {}); } } catch { }
}
let homeRendered = false;
function renderHome() {
  renderHud();
  if (!data) return;
  const query = normalize($("#search").value);
  const pending = $("#pending");
  pending.replaceChildren(...data.requests.map(request => {
    const failed = request.status.state === "failed";
    const button = node("button", {type: "button", className: "request" + (failed ? " failed" : "")}, [
      node("span", {}, [node("strong", {textContent: request.name}),
        node("small", {textContent: failed ? "Échec : " + (request.status.message || "réessaie") : request.status.state === "running" ? "Génération en cours…" : "En attente du cloud…"})]),
      node("span", {className: "chip", textContent: failed ? "Voir" : "Suivre", style: "flex:none"})]);
    button.addEventListener("click", () => go("track", request.id));
    return button;
  }));
  const groups = new Map();
  for (const company of data.companies.values()) groups.set(company.id, {company, items: []});
  for (const portfolio of data.portfolios.values()) {
    const key = groups.has(portfolio.company) ? portfolio.company : "__autres";
    if (!groups.has(key)) groups.set(key, {company: {id: "", name: "Autres portfolios", fields: {}}, items: []});
    groups.get(key).items.push(portfolio);
  }
  const visible = [...groups.values()].filter(({company, items}) => !query ||
    normalize(company.name + " " + (company.fields && company.fields.Description)).includes(query) || items.some(p => normalize(p.name).includes(query)))
    .sort((a, b) => (b.items.length > 0) - (a.items.length > 0) || a.company.name.localeCompare(b.company.name, "fr"));
  const list = $("#companies");
  if (!visible.length) {
    list.replaceChildren(node("p", {className: "empty", textContent: query ? "Aucun résultat pour cette recherche." : "Aucune entreprise pour l’instant. Crée ton premier portfolio avec le bouton ci-dessous, ou ouvre AVENYX OS sur ton PC pour synchroniser tes entreprises."}));
    return;
  }
  list.replaceChildren(...visible.map(({company, items}) => {
    items.sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
    const actions = company.id ? node("button", {type: "button", className: "ghost", textContent: "＋ Portfolio", ariaLabel: "Nouveau portfolio pour " + company.name}) : null;
    if (actions) actions.addEventListener("click", () => go("create", company.id));
    const card = node("article", {className: "company glass" + (homeRendered ? "" : " enter")}, [
      node("div", {className: "meta"}, [node("h2", {textContent: company.name}), actions]),
      company.fields && company.fields.Description ? node("p", {textContent: company.fields.Description}) : null,
      items.length ? node("div", {className: "portfolios"}, items.map(portfolio => {
        const button = node("button", {type: "button", className: "portfolio"}, [
          node("span", {}, [node("strong", {textContent: portfolio.name}),
            node("small", {textContent: [portfolio.origin === "mobile" ? "Créé sur le téléphone" : "Créé sur le PC", dateText(portfolio.created)].filter(Boolean).join(" · ")})])]);
        button.addEventListener("click", () => go("viewer", portfolio.id));
        return button;
      })) : null]);
    return card;
  }));
  list.querySelectorAll(".company.enter").forEach((card, i) => card.style.setProperty("--i", Math.min(i, 8)));
  homeRendered = true;
}

// ---------- Lecteur ----------
// Cadre créé à chaque ouverture (aucun cadre vide dans la page) ; aucun script n'y est autorisé (sandbox).
function newFrame() {
  const frame = node("iframe", {id: "frame", title: "Portfolio"});
  frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
  $("#frame-slot").replaceChildren(frame);
  return frame;
}
async function openViewer(id) {
  $("#frame-slot").replaceChildren();
  const status = $("#viewer-status");
  $("#delete").hidden = true;
  if (!data) await refresh();
  const portfolio = data && data.portfolios.get(id);
  if (!portfolio) { setNotice(status, "Portfolio introuvable. Il est peut-être encore en cours de synchronisation.", true); return; }
  $("#viewer-title").textContent = portfolio.name;
  $("#viewer-company").textContent = portfolio.companyName || "";
  $("#pdf").hidden = !portfolio.pdfSha;
  $("#delete").hidden = false;
  setNotice(status, "Ouverture du portfolio…");
  try {
    let html = await (await blob(portfolio.htmlSha)).text();
    // Les liens s'ouvrent hors du lecteur.
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, match => match + "<base target='_blank'>") : "<base target='_blank'>" + html;
    if (location.hash !== "#viewer/" + id) return;
    newFrame().srcdoc = html;
    setNotice(status, "");
  } catch (error) { setNotice(status, error.message, true); }
}
async function openPdf() {
  const portfolio = data && data.portfolios.get(location.hash.split("/")[1]);
  if (!portfolio || !portfolio.pdfSha) return;
  const button = $("#pdf"), status = $("#viewer-status");
  button.disabled = true; setNotice(status, "Préparation du PDF…");
  try {
    const bytes = await (await blob(portfolio.pdfSha)).arrayBuffer();
    const name = (portfolio.name || "portfolio").replace(/[^\p{L}\p{N} _-]+/gu, "").trim() + ".pdf";
    const file = new File([bytes], name, {type: "application/pdf"});
    setNotice(status, "");
    if (navigator.canShare && navigator.canShare({files: [file]})) await navigator.share({files: [file], title: portfolio.name});
    else {
      const url = URL.createObjectURL(file);
      const link = node("a", {href: url, target: "_blank", download: name});
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  } catch (error) { if (error.name !== "AbortError") setNotice(status, error.message, true); }
  finally { button.disabled = false; }
}

// Suppression : le portfolio disparaît du dépôt, donc du téléphone et de tous les PC à leur prochaine synchronisation.
// meta.json part en premier : sans lui, le portfolio n'existe plus pour le téléphone ni pour les PC.
async function deletePortfolio() {
  const id = location.hash.split("/")[1];
  const portfolio = data && data.portfolios.get(id);
  if (!portfolio) return;
  if (!confirm("Supprimer « " + portfolio.name + " » ?\n\nIl disparaîtra aussi de tes PC. Cette action est définitive.")) return;
  const button = $("#delete"), status = $("#viewer-status");
  button.disabled = true; setNotice(status, "Suppression…");
  try {
    for (const name of ["meta.json", "portfolio.html", "portfolio.pdf"]) {
      const path = "portfolios/" + id + "/" + name, sha = data.files.get(path);
      if (!sha) continue;
      const response = await gh("contents/" + session.account + "/" + path,
        {method: "DELETE", body: {message: "Téléphone · " + session.account + " · suppression de " + portfolio.name, sha, branch: Branch}});
      if (!response.ok && response.status !== 404) throw new Error("Suppression impossible (" + response.status + "). Vérifie ta connexion puis réessaie.");
      data.files.delete(path);
    }
    data.portfolios.delete(id);
    renderHome();
    go("home");
    refresh(true);
  } catch (error) { setNotice(status, error.message, true); }
  finally { button.disabled = false; }
}

// ---------- Création ----------
function prepareCreate(companyId) {
  const form = $("#create-form");
  form.reset();
  setNotice($("#create-status"), "");
  const company = companyId && data && data.companies.get(companyId);
  form.elements.company.value = company ? company.id : "";
  if (company) {
    form.elements.name.value = company.name;
    form.elements.maps.value = (company.fields && company.fields["Lien Google Maps"]) || "";
    form.elements.description.value = (company.fields && company.fields.Description) || "";
  }
  const retry = sessionStorage.getItem("avenyx-retry");
  if (retry) {
    sessionStorage.removeItem("avenyx-retry");
    const previous = JSON.parse(retry);
    for (const field of ["company", "name", "maps", "description"]) form.elements[field].value = previous[field] || "";
  }
}
function mapsLink(value) {
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (host === "maps.app.goo.gl" || host === "goo.gl" || /^(www\.)?google\.(com|fr)$/.test(host) || /^maps\.google\.(com|fr)$/.test(host));
  } catch { return false; }
}
async function submitCreate(event) {
  event.preventDefault();
  const form = event.currentTarget, status = $("#create-status"), button = form.querySelector("button[type=submit]");
  const name = form.elements.name.value.trim(), maps = form.elements.maps.value.trim(), description = form.elements.description.value.trim();
  if (!name || !description) { setNotice(status, "Renseigne le nom et la description.", true); return; }
  if (!mapsLink(maps)) { setNotice(status, "Colle un lien Google Maps en https (maps.app.goo.gl ou google.com/maps).", true); return; }
  // Demandée pendant le geste (bouton « Créer ») : prévenir quand le portfolio est prêt, même si l'app passe en arrière-plan.
  try { if ("Notification" in self && Notification.permission === "default") Notification.requestPermission().catch(() => {}); } catch { }
  const id = newId();
  const request = {format: Format, id, account: session.account, name, maps, description, created: new Date().toISOString()};
  if (/^[A-Za-z0-9_-]{1,64}$/.test(form.elements.company.value)) request.company = form.elements.company.value;
  button.disabled = true; setNotice(status, "Envoi de la demande…");
  try {
    const response = await gh("contents/" + session.account + "/requests/" + id + ".json",
      {method: "PUT", body: {message: "Téléphone · " + session.account + " · nouveau portfolio", content: utf8Base64(JSON.stringify(request, null, 2)), branch: Branch}});
    if (!response.ok) throw new Error("La demande n’a pas pu être envoyée (" + response.status + "). Vérifie ta connexion.");
    sessionStorage.setItem("avenyx-request-" + id, JSON.stringify(request));
    if (data) data.requests.unshift({...request, status: {state: "queued"}});
    go("track", id);
  } catch (error) { setNotice(status, error.message, true); }
  finally { button.disabled = false; }
}

// ---------- Nouvelle entreprise ----------
// La fiche part dans le dépôt de données au format partagé avec le PC ; les PC la récupèrent à leur prochaine synchronisation.
function newId() {
  const random = crypto.getRandomValues(new Uint8Array(4));
  return "m" + Date.now().toString(36) + [...random].map(b => b.toString(16).padStart(2, "0")).join("");
}
function prepareCompany() {
  $("#company-form").reset();
  setNotice($("#company-status"), "");
}
async function submitCompany(thenPortfolio) {
  const form = $("#company-form"), status = $("#company-status");
  const value = name => form.elements[name].value.trim();
  const name = value("name"), maps = value("maps");
  if (!name) { setNotice(status, "Renseigne le nom de l’entreprise.", true); return; }
  if (maps && !mapsLink(maps)) { setNotice(status, "Le lien Google Maps doit commencer par https (maps.app.goo.gl ou google.com/maps).", true); return; }
  const twin = data && [...data.companies.values()].find(c => normalize(c.name) === normalize(name));
  if (twin && !confirm("« " + twin.name + " » existe déjà. Créer quand même une deuxième fiche ?")) return;
  const fields = {Statut: "À vérifier"};
  if (value("description")) fields.Description = value("description");
  if (maps) fields["Lien Google Maps"] = maps;
  if (value("sector")) fields.Secteur = value("sector");
  if (value("city")) fields.Ville = value("city");
  const company = {format: Format, id: newId(), name, fields};
  form.querySelectorAll("button").forEach(b => { b.disabled = true; });
  setNotice(status, "Enregistrement…");
  try {
    const response = await gh("contents/" + session.account + "/companies/" + company.id + ".json",
      {method: "PUT", body: {message: "Téléphone · " + session.account + " · nouvelle entreprise", content: utf8Base64(JSON.stringify(company)), branch: Branch}});
    if (!response.ok) throw new Error("L’entreprise n’a pas pu être enregistrée (" + response.status + "). Vérifie ta connexion.");
    if (data) { data.companies.set(company.id, company); renderHome(); }
    if (thenPortfolio) go("create", company.id); else go("home");
    refresh(true);
  } catch (error) { setNotice(status, error.message, true); }
  finally { form.querySelectorAll("button").forEach(b => { b.disabled = false; }); }
}

// ---------- Paramètres ----------
function applyMotion() {
  let reduced = false;
  try { reduced = localStorage.getItem("avenyx-motion") === "reduced"; } catch { }
  if (reduced) document.documentElement.dataset.motion = "reduced"; else delete document.documentElement.dataset.motion;
  return reduced;
}
async function renderSettings() {
  $("#settings-account").textContent = session.account === "Clement" ? "Clément" : session.account;
  $("#settings-motion").checked = applyMotion();
  $("#settings-version").textContent = "Site AVENYX OS " + SiteVersion + ".";
  setNotice($("#settings-status"), "");
  const sync = $("#settings-sync");
  if (!data) sync.textContent = "Pas encore chargé.";
  else {
    const minutes = Math.round((Date.now() - loadedAt) / 60000);
    sync.textContent = data.companies.size + " entreprise(s) et " + data.portfolios.size + " portfolio(s). " +
      (data.offline ? "Hors ligne : dernière copie gardée sur le téléphone." : "À jour " + (minutes < 1 ? "à l’instant." : "il y a " + minutes + " min."));
  }
  const cacheText = $("#settings-cache");
  try {
    const store = await cache();
    const count = store ? (await store.keys()).filter(k => k.url.includes("/blob/")).length : 0;
    const estimate = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    cacheText.textContent = count + " fichier(s) gardé(s) pour la consultation hors ligne" + (estimate && estimate.usage ? " (" + Math.max(1, Math.round(estimate.usage / 1048576)) + " Mo)." : ".");
  } catch { cacheText.textContent = "Stockage hors ligne indisponible sur ce navigateur."; }
}

// ---------- Suivi ----------
// Notification locale (application ouverte en arrière-plan) : un toucher rouvre le bon écran.
async function notify(title, body, hash, tag) {
  try {
    if (!document.hidden || !("Notification" in self) || Notification.permission !== "granted" || !("serviceWorker" in navigator)) return;
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification(title, {body, tag, icon: "icons/icon-192.png", badge: "icons/icon-192.png", data: {hash}});
  } catch { /* notifications indisponibles : l'écran de suivi suffit */ }
}
function setRing(percent) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  $("#track-ring").style.setProperty("--value", value);
  $("#track-ring").classList.toggle("empty", value === 0);
  $("#track-percent").replaceChildren(String(value), node("small", {textContent: "%"}));
}
function startTrack(id) {
  const box = $(".track"), message = $("#track-message"), clock = $("#track-clock"), open = $("#track-open");
  let request = null;
  try { request = JSON.parse(sessionStorage.getItem("avenyx-request-" + id)); } catch { }
  if (!request && data) request = data.requests.find(r => r.id === id) || null;
  $("#track-name").textContent = request ? request.name : "";
  box.className = "track glass"; open.hidden = true;
  const started = request && Date.parse(request.created) || Date.now();
  // Progression estimée : la génération dure 2 à 4 minutes ; l'anneau ralentit à l'approche de la fin sans l'atteindre seul.
  let phase = "queued";
  const progress = () => {
    if (phase === "done") return 100;
    const seconds = (Date.now() - started) / 1000;
    return phase === "queued" ? Math.min(12, 4 + seconds / 4) : 12 + 82 * (1 - Math.exp(-seconds / 110));
  };
  const phases = {queued: "Liaison avec le cloud", running: "Rédaction et mise en page", done: "Transmission terminée", failed: "Création interrompue"};
  setRing(0);
  setTimeout(() => setRing(progress()), 60);
  const show = state => {
    phase = state;
    $("#track-phase").textContent = phases[state] || "";
    if (state !== "failed") setRing(progress());
    const order = ["queued", "running", "done"];
    $(".steps").querySelectorAll("li").forEach(li => {
      const index = order.indexOf(li.dataset.step), current = order.indexOf(state === "failed" ? "running" : state);
      li.className = index < current || state === "done" ? "passed" : index === current ? "active" : "";
    });
  };
  show("queued");
  message.textContent = "Demande envoyée. Le cloud démarre la génération…";
  const tick = async () => {
    const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
    clock.textContent = "Temps écoulé : " + Math.floor(seconds / 60) + " min " + String(seconds % 60).padStart(2, "0") + " s";
    try {
      const response = await gh("contents/" + session.account + "/requests/" + id + ".status.json?ref=" + Branch, {raw: true});
      if (response.status === 404) return;
      if (!response.ok) return;
      const status = await response.json();
      if (status.state === "running") { show("running"); message.textContent = status.message || "Génération en cours…"; }
      if (status.state === "failed") {
        stopTrack(); show("failed"); box.classList.add("failed");
        message.textContent = "La création a échoué : " + (status.message || "erreur inconnue.");
        notify("Création interrompue", (request ? request.name + " : " : "") + (status.message || "réessaie depuis l’application."), "#track/" + id, "avenyx-" + id);
        open.hidden = false; open.textContent = "Réessayer";
        open.onclick = () => { if (request) sessionStorage.setItem("avenyx-retry", JSON.stringify(request)); go("create"); };
      }
      if (status.state === "done") {
        stopTrack(); show("done"); box.classList.add("done");
        message.textContent = "Portfolio prêt" + (status.seconds ? " (généré en " + Math.round(status.seconds / 60 * 10) / 10 + " min)." : ".");
        open.hidden = false; open.textContent = "Ouvrir le portfolio";
        open.onclick = () => go("viewer", status.portfolio);
        notify("Portfolio prêt", (request ? request.name : "Ton portfolio") + " est prêt à présenter.", "#viewer/" + status.portfolio, "avenyx-" + id);
        await refresh(true);
        setTimeout(() => { if (location.hash === "#track/" + id) go("viewer", status.portfolio); }, 1200);
      }
    } catch { message.textContent = "Connexion perdue, nouvel essai dans quelques secondes…"; }
  };
  stopTrack();
  tick();
  poll = setInterval(tick, 10000);
  clockTimer = setInterval(() => {
    const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
    if (!box.classList.contains("done") && !box.classList.contains("failed")) setRing(progress());
    if (!box.classList.contains("done") && !box.classList.contains("failed"))
      clock.textContent = "Temps écoulé : " + Math.floor(seconds / 60) + " min " + String(seconds % 60).padStart(2, "0") + " s";
  }, 1000);
}
let clockTimer = null;
function stopTrack() { clearInterval(poll); clearInterval(clockTimer); poll = clockTimer = null; }

// ---------- Navigation ----------
// Même adresse (l'app installée s'ouvre sur #home) : aucun hashchange n'est émis, l'écran est donc redessiné directement.
function go(name, id = "") {
  const target = "#" + name + (id ? "/" + id : "");
  if (location.hash === target) route(); else location.hash = target;
}
function route() {
  loadSession();
  let [name, id] = location.hash.slice(1).split("/");
  if (!session) {
    name = "login";
    if (location.hash !== "#login") try { history.replaceState(null, "", "#login"); } catch { }
  }
  else if (!screens.includes(name) || name === "login") name = "home";
  if (name !== "track") stopTrack();
  for (const screen of screens) $("#" + screen).hidden = screen !== name;
  window.scrollTo(0, 0);
  if (name === "login") {
    const last = localStorage.getItem("avenyx-account");
    const choice = last && $("#login-form").querySelector("input[value='" + last + "']");
    if (choice) choice.checked = true;
  }
  if (name === "home") { $("#who").textContent = session.account === "Clement" ? "Clément" : session.account; refresh(); }
  if (name === "viewer") openViewer(id);
  if (name === "create") prepareCreate(id);
  if (name === "company") prepareCompany();
  if (name === "settings") renderSettings();
  if (name === "track") startTrack(id);
}

$("#login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget, status = $("#login-status"), button = form.querySelector("button");
  const account = form.elements.account.value, password = form.elements.password.value;
  if (!account) { setNotice(status, "Choisis ton compte.", true); return; }
  button.disabled = true; setNotice(status, "Vérification…");
  try {
    const response = await fetch("access.json", {cache: "no-cache"});
    if (!response.ok) throw new Error("Accès indisponible. Vérifie ta connexion puis réessaie.");
    const grant = await openAccess(await response.json(), account, password);
    if (!grant) { setNotice(status, "Mot de passe incorrect.", true); form.elements.password.select(); return; }
    sessionStorage.setItem("avenyx-session", JSON.stringify({account, token: grant.token, repository: grant.repository}));
    try { localStorage.setItem("avenyx-account", account); } catch { }
    form.elements.password.value = "";
    setNotice(status, "");
    go("home");
  } catch (error) { setNotice(status, error.message, true); }
  finally { button.disabled = false; }
});
$("#logout").addEventListener("click", () => logout());
$("#search").addEventListener("input", renderHome);
$("#new").addEventListener("click", () => go("create"));
$("#new-company").addEventListener("click", () => go("company"));
$("#open-settings").addEventListener("click", () => go("settings"));
$("#company-form").addEventListener("submit", event => { event.preventDefault(); submitCompany(false); });
$("#company-then-portfolio").addEventListener("click", () => submitCompany(true));
$("#settings-refresh").addEventListener("click", async () => {
  setNotice($("#settings-status"), "Actualisation…");
  await refresh(true);
  await renderSettings();
  setNotice($("#settings-status"), "À jour.");
});
$("#settings-motion").addEventListener("change", event => {
  try { if (event.target.checked) localStorage.setItem("avenyx-motion", "reduced"); else localStorage.removeItem("avenyx-motion"); } catch { }
  applyMotion();
});
$("#settings-clear").addEventListener("click", async () => {
  if (!confirm("Vider les portfolios gardés hors ligne ? Ils seront retéléchargés à la prochaine ouverture.")) return;
  try { if ("caches" in self) await caches.delete(BlobCache); } catch { }
  await renderSettings();
  setNotice($("#settings-status"), "Copie hors ligne vidée.");
});
applyMotion();
$("#create-form").addEventListener("submit", submitCreate);
$("#pdf").addEventListener("click", openPdf);
$("#delete").addEventListener("click", deletePortfolio);
document.querySelectorAll("[data-back]").forEach(button => button.addEventListener("click", () => go("home")));
addEventListener("hashchange", route);
addEventListener("online", () => { $("#offline").hidden = true; refresh(true); });
addEventListener("offline", () => { $("#offline").hidden = false; });
document.addEventListener("visibilitychange", () => { if (!document.hidden && session && location.hash.startsWith("#home")) refresh(true); });
// Service worker refusé (mode Isolement de l'iPhone, navigation privée) : le site marche sans copie hors ligne.
try { if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {}); } catch { /* indisponible */ }
route();
