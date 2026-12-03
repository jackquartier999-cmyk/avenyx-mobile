// Service worker : coquille de l'application disponible hors ligne. Les données (api.github.com) ne passent jamais par ici ;
// les portfolios consultés sont gardés par l'application elle-même (Cache Storage, contenu repéré par empreinte).
const Shell = "avenyx-coquille-3";
const Files = ["./", "index.html", "app.css", "holo.css", "app.js", "access.js", "access.json", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/avenyx-logo.png", "icons/avenyx-mark.png"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(Shell).then(cache => cache.addAll(Files)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith("avenyx-coquille-") && k !== Shell).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// Réseau d'abord (mises à jour immédiates du site), copie locale si hors ligne.
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin) return;
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok) { const copy = response.clone(); caches.open(Shell).then(cache => cache.put(event.request, copy)); }
    return response;
  }).catch(() => caches.match(event.request, {ignoreSearch: true}).then(hit => hit || caches.match("index.html"))));
});
// Toucher une notification (portfolio prêt, création interrompue) : rouvre l'application sur le bon écran.
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const wanted = event.notification.data && event.notification.data.hash;
  const hash = /^#[a-z]+(\/[A-Za-z0-9_-]{1,64})?$/.test(wanted || "") ? wanted : "#home";
  const target = new URL("./" + hash, self.registration.scope).href;
  event.waitUntil(self.clients.matchAll({type: "window", includeUncontrolled: true}).then(list => {
    for (const client of list) if ("focus" in client) return client.focus().then(c => (c || client).navigate(target)).catch(() => self.clients.openWindow(target));
    return self.clients.openWindow(target);
  }));
});
