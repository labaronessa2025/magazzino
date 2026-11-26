// Service worker del magazzino: tiene in cache solo la pagina (shell) per l'avvio senza rete.
// Si cancellano solo le cache «magazzino-*»: l'origine labaronessa2025.github.io è comune ad altre pagine Pages.
// Shell: prima la rete, poi la cache (niente nomi con hash: la cache-first fisserebbe un app.js vecchio).
// Font Google: dalla cache se ci sono. Le risposte dell'API (altra origine) non passano mai di qui.
const CACHE = "magazzino-v10"; // da alzare a ogni rilascio della pagina
const SHELL = [
  "./", "index.html", "app.css", "app.js", "coda.js", "regole.js", "utili.js", "titolare.js",
  "logo.png", "icona-192.png", "icona-512.png", "manifest.webmanifest",
];
const FONT = ["https://fonts.googleapis.com", "https://fonts.gstatic.com"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "no-cache" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((k) => Promise.all(k.filter((x) => x.startsWith("magazzino-") && x !== CACHE).map((x) => caches.delete(x))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (FONT.includes(url.origin)) {
    e.respondWith(
      caches.match(req).then((c) =>
        c ?? fetch(req).then((r) => {
          if (r.ok || r.type === "opaque") {
            const copia = r.clone();
            caches.open(CACHE).then((x) => x.put(req, copia));
          }
          return r;
        })
      ),
    );
    return;
  }
  if (url.origin !== self.location.origin) return; // API e tutto il resto: mai in cache
  e.respondWith(
    fetch(req, { cache: "no-cache" }) // sempre ricontrollato col server: niente app.js vecchio dalla cache HTTP
      .then((r) => {
        if (r.ok) {
          const copia = r.clone();
          caches.open(CACHE).then((x) => x.put(req, copia));
        }
        return r;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((c) => c ?? caches.match("index.html"))),
  );
});
