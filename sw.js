/* WalletWeb — service worker: la app funciona sin conexión. No guarda datos financieros: solo los archivos de la app. */
const VERSION = 'walletweb-v1.44.0';
// El lector de facturas va en una caché aparte que no se borra con cada versión de la app (son ~6 MB):
// se descarga una sola vez. Subir VENDOR solo si cambian los archivos de vendor/tesseract.
const VENDOR = 'walletweb-vendor-1';
const SHELL = ['./', './index.html', './styles.css', './core.js', './app-base.js', './app-views.js', './app-forms.js', './app-scan.js', './app-main.js', './app-charts.js', './app-fx.js', './app-loans.js', './app-colors.js', './app-profiles.js', './app-drive.js', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png', './vendor/leaflet/leaflet.js', './vendor/leaflet/leaflet.css'];
// Misma elección que hace el lector (tesseract.js) según lo que admite el teléfono: así se descarga solo la versión que se va a usar.
const wasmOk = b => { try { return WebAssembly.validate(new Uint8Array(b)); } catch (e) { return false; } };
function ocrFiles() {
  const relaxed = wasmOk([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11]);
  const simd = wasmOk([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
  const core = relaxed ? 'tesseract-core-relaxedsimd-lstm.wasm.js' : simd ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js';
  return ['./vendor/tesseract/tesseract.min.js', './vendor/tesseract/worker.min.js', './vendor/tesseract/' + core, './vendor/tesseract/lang/spa.traineddata.gz'];
}
// Descarga en segundo plano lo que falte del lector (si se corta, se retoma la próxima vez que se abra la app)
let warming = null;
function warmOcr() {
  if (warming) return warming;
  warming = (async () => {
    const c = await caches.open(VENDOR);
    for (const f of ocrFiles()) {
      const url = new URL(f, self.registration.scope).href;
      if (await c.match(url)) continue;
      try { const r = await fetch(url, { cache: 'no-cache' }); if (r.ok) await c.put(url, r); } catch (e) { break; } // sin conexión: se intenta otro día
    }
  })().finally(() => { warming = null; });
  return warming;
}
async function offlineStatus() {
  const c = await caches.open(VENDOR), s = await caches.open(VERSION);
  let ocr = 0; const files = ocrFiles(); for (const f of files) if (await c.match(new URL(f, self.registration.scope).href)) ocr++;
  let shell = 0; for (const f of SHELL) if (await s.match(new URL(f, self.registration.scope).href)) shell++;
  return { version: VERSION, shell: shell === SHELL.length, ocr: ocr === files.length, ocrDone: ocr, ocrTotal: files.length, warming: !!warming };
}
self.addEventListener('install', e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION && k !== VENDOR).map(k => caches.delete(k)))).then(() => self.clients.claim()));
  warmOcr();
});
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'warm') e.waitUntil(warmOcr());
  if (d.type === 'status') e.waitUntil(offlineStatus().then(st => e.source && e.source.postMessage({ type: 'offline-status', status: st })));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // Abrir la app: primero lo guardado (abre al instante, con o sin señal) y se actualiza en segundo plano para la próxima vez.
  if (req.mode === 'navigate') {
    const fresh = fetch(req).then(r => { if (r.ok) { const copy = r.clone(); caches.open(VERSION).then(c => c.put('./index.html', copy)); } return r; });
    e.waitUntil(fresh.then(() => {}, () => {}));
    e.respondWith(caches.match('./index.html').then(hit => hit || fresh));
    return;
  }
  const vendor = url.pathname.includes('/vendor/tesseract/');
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(vendor ? VENDOR : VERSION).then(c => c.put(req, copy)); }
    return r;
  })));
});
