// Show Ops — offline copy (service worker). Added 2026-11-15 with dashboard r16 / Show Hours t1.4.
//
// What it keeps on the device: the three page shells ("/" = dashboard, "/time" = Show Hours, "/pull" = Pull Status,
// added 2026-12-03), the DM Sans font, the icons and the manifest. That is what lets the pages open with no signal.
// What it never touches: data. Airtable reads and writes (/v0/...), /timedrafts, /notes, /flags, /radar,
// /upload, /tmp, /infodoc and /rw/... always go straight to the network. The pages keep their own last copy of data
// in localStorage and say so when they cannot refresh.
//
// Pages are network-first: with a connection you always get the newest deploy, and the copy on the device is
// refreshed. Only when the network fails, or takes longer than PAGE_WAIT_MS, is the saved copy used.
// Bump VERSION only when this file's behaviour changes; page updates do not need it.
//
// To switch it off: deploy a sw.js whose install handler calls self.skipWaiting() and whose activate handler
// deletes every "showops-shell-" cache and calls self.registration.unregister(). See the runbook.

const VERSION = "2026-12-03-1";
const CACHE = "showops-shell-" + VERSION;
const FONT = "/fonts/dm-sans-latin-wght-normal.woff2";
const SHELL = ["/", "/time", "/pull", FONT, "/manifest.json", "/icon-192.png", "/apple-touch-icon.png"];
const PAGE_WAIT_MS = 3500;

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => Promise.allSettled(SHELL.map(u => fetch(u, { cache: "reload" }).then(res => { if (res.ok && !res.redirected) return cache.put(u, res); }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith("showops-shell-") && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function shellKey(url) {
  if (url.pathname === "/" || url.pathname === "/index.html") return "/";
  if (url.pathname === "/time" || url.pathname === "/time.html") return "/time";
  if (url.pathname === "/pull" || url.pathname === "/pull.html") return "/pull";
  return null;
}
function isStatic(url) {
  return url.pathname.startsWith("/fonts/") || url.pathname === "/manifest.json" || /^\/(icon-192|icon-512|apple-touch-icon)\.png$/.test(url.pathname);
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const key = shellKey(url);
  if (key && (req.mode === "navigate" || req.destination === "document")) { event.respondWith(pageNetworkFirst(key)); return; }
  if (isStatic(url)) { event.respondWith(cacheFirst(req, url.pathname)); return; }
  // everything else: not handled here, the browser goes to the network as usual
});

// The page itself is the same file whatever the query string (the page reads ?show=, ?order= or ?c= on its own), so one saved copy per page.
async function pageNetworkFirst(key) {
  const cache = await caches.open(CACHE);
  const fromNet = fetch(key, { cache: "no-store" }).then(res => {
    if (res.ok && !res.redirected) cache.put(key, res.clone());
    return res;
  });
  const saved = await cache.match(key);
  if (!saved) return fromNet;                          // first ever visit: nothing saved yet
  let timer;
  const slow = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("slow")), PAGE_WAIT_MS); });
  try {
    const res = await Promise.race([fromNet, slow]);
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res;
  } catch (e) {
    fromNet.catch(() => {});                           // still let it finish and refresh the saved copy if it can
    return saved;
  } finally { clearTimeout(timer); }
}

async function cacheFirst(req, key) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(key);
  if (saved) return saved;
  const res = await fetch(req);
  if (res.ok && !res.redirected) cache.put(key, res.clone());
  return res;
}
