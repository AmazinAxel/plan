// The whole backend: a Bun HTTP server over one SQLite file. Meant to sit
// behind `tailscale serve`, which terminates HTTPS and limits access to the
// tailnet, so there is no auth here at all — bind it to anything but localhost
// and anyone who can reach the port has the data.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliCompressSync, constants as zlib } from "node:zlib";
import { getData, getJson, putData, isDestructive, backupData, openDb, dropCache, type Data } from "./src/plan-store";
import {
  ALLOWED_TYPES, DISOWN_WINDOW_MS, MAX_IMAGE_BYTES, SWEEP_GRACE_MS, deleteImage, getImage,
  imageMeta, imageRefs, isImageId, putImage, reconcile, sweep,
} from "./src/images";
import { buildIcs } from "./src/calendar";

const DATA_DIR = resolve(process.env.PLAN_DATA_DIR || "data");
const DIST = join(import.meta.dir, "dist");

mkdirSync(DATA_DIR, { recursive: true });
const db = openDb(join(DATA_DIR, "plan.db"));

// Collect anything the PUT-time diff couldn't see (an upload whose save never
// landed). Event-driven, not polled: once at startup (uploads from before a
// restart), then only when an upload's grace runs out — an idle server runs
// no timers at all. One timer, pushed out by each later upload.
const runSweep = () => { try { sweep(db, getData(db)); } catch (e) { console.error("sweep", e); } };
runSweep();
let sweepDue = 0, sweepTimer: ReturnType<typeof setTimeout> | null = null;
const armSweep = () => {
  sweepTimer = setTimeout(() => {
    if (Date.now() < sweepDue) return armSweep();
    sweepTimer = null;
    runSweep();
  }, sweepDue - Date.now());
};
const scheduleSweep = (uploadedAt = Date.now()) => {
  sweepDue = Math.max(sweepDue, uploadedAt + SWEEP_GRACE_MS + 60_000);
  if (!sweepTimer) armSweep();
};
// Uploads from before a restart still inside their grace: the startup sweep
// skipped them, so their turn comes when the newest one's grace runs out.
const newest = db.query<{ at: number | null }, []>("SELECT MAX(at) AS at FROM images").get()?.at;
if (newest && newest > Date.now() - SWEEP_GRACE_MS) scheduleSweep(newest);

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers || {}) },
  });

// POST /api/img                 -> store the body, return { id }
// GET|HEAD|DELETE /api/img/<id> -> fetch / probe / drop one image
async function handleImage(req: Request, id: string): Promise<Response> {
  if (req.method === "POST") {
    if (id) return new Response(null, { status: 404 });
    const type = (req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (!ALLOWED_TYPES.has(type)) return json({ error: "unsupported type" }, { status: 415 });
    // Reject on the declared length before buffering the body into memory.
    const declared = Number(req.headers.get("Content-Length") || 0);
    if (declared > MAX_IMAGE_BYTES) return json({ error: "too large" }, { status: 413 });
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.byteLength === 0) return json({ error: "empty" }, { status: 400 });
    if (bytes.byteLength > MAX_IMAGE_BYTES) return json({ error: "too large" }, { status: 413 });
    const newId = crypto.randomUUID();
    putImage(db, newId, type, bytes);
    scheduleSweep();
    return json({ id: newId }, { status: 201 });
  }

  if (!isImageId(id)) return new Response(null, { status: 404 });

  // HEAD is how the client confirms a broken <img> is genuinely missing rather
  // than a dropped connection, before it drops the reference.
  if (req.method === "HEAD") return new Response(null, { status: imageMeta(db, id) ? 200 : 404 });

  if (req.method === "GET") {
    const img = getImage(db, id);
    if (!img) return new Response(null, { status: 404 });
    // Ids are unique per upload and an image is never rewritten, so the bytes at
    // a given URL can't change — the browser may keep them forever, and never
    // re-requests one on a reload or plan switch.
    return new Response(img.bytes, {
      headers: { "Content-Type": img.ct, "Cache-Control": "private, max-age=31536000, immutable" },
    });
  }

  // Only used for the narrow case of an upload whose reference never made it
  // into the blob (the entry was deleted while the bytes were still uploading).
  // The id must be unreferenced *and* young enough that it can only be the
  // caller's own abandoned upload.
  if (req.method === "DELETE") {
    const meta = imageMeta(db, id);
    if (!meta) return new Response(null, { status: 204 });
    if (Date.now() - meta.at > DISOWN_WINDOW_MS) return json({ error: "too old" }, { status: 409 });
    if (imageRefs(getData(db)).has(id)) return json({ error: "referenced" }, { status: 409 });
    deleteImage(db, id);
    return new Response(null, { status: 204 });
  }

  return new Response(null, { status: 405 });
}

// PUT /api/data as one transaction: the version check, the backup, the write
// and the deletion of the images it drops all commit together.
const saveData = db.transaction((body: Data, expected: string | null): Response => {
  // Optimistic concurrency: a write declares the version it was based on; if
  // that's stale, another device wrote first, so reject with 409 + the current
  // data instead of clobbering it.
  const current = getData(db);
  if (expected !== null && expected !== String(current.version)) {
    return new Response(getJson(db), {
      status: 409,
      headers: { "Content-Type": "application/json", "X-Plan-Version": String(current.version) },
    });
  }
  const next = { ...body, version: current.version + 1 };
  // Snapshot the state being replaced when this write deletes a plan or list.
  if (isDestructive(current, next)) backupData(db, current);
  putData(db, next);
  reconcile(db, current, next);
  return new Response(null, { status: 204, headers: { "X-Plan-Version": String(next.version) } });
});


// ---- compression ----
// Static files are compressed once, at build time (build.ts writes .br/.gz next
// to each; the homelab's Nix build runs it), so serving them costs no CPU. Only
// the page and /api/data change at runtime: compressed on first request per
// data version and kept, so repeat requests are a lookup.
type Encoding = "br" | "gzip" | null;
const pickEncoding = (req: Request): Encoding => {
  const ae = req.headers.get("Accept-Encoding") ?? "";
  return /\bbr\b/.test(ae) ? "br" : /\bgzip\b/.test(ae) ? "gzip" : null;
};

type Packed = { raw: Uint8Array<ArrayBuffer>; br?: Uint8Array<ArrayBuffer>; gz?: Uint8Array<ArrayBuffer> };
// Quality 5: a fresh version's first compression stays around a millisecond.
const brotli = (b: Uint8Array) =>
  new Uint8Array(brotliCompressSync(b, { params: { [zlib.BROTLI_PARAM_QUALITY]: 5 } }));

function encoded(req: Request, p: Packed, headers: Record<string, string>): Response {
  const enc = p.raw.length > 1024 ? pickEncoding(req) : null;
  const body = enc === "br" ? (p.br ??= brotli(p.raw)) : enc === "gzip" ? (p.gz ??= Bun.gzipSync(p.raw)) : p.raw;
  const h: Record<string, string> = { ...headers, Vary: "Accept-Encoding" };
  if (enc) h["Content-Encoding"] = enc;
  return new Response(req.method === "HEAD" ? null : body, { headers: h });
}

// Current-version bodies (dropped on the next version).
let pageCache: { version: number; p: Packed } | null = null;
let dataCache: { version: number; p: Packed } | null = null;
let icsCache: { version: number; body: string } | null = null;
// Scripts only from this origin. Images are open because a plan background is
// any URL the user pastes. Inline *scripts* are not allowed — the boot blob is
// a JSON data block, which the browser never executes.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://amazinaxel.com",
  "font-src 'self' https://amazinaxel.com",
  "img-src * data: blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// On every response. API responses default to no-store: they carry private data
// and must never sit in a cache.
function harden(res: Response, path: string): Response {
  const h = res.headers;
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Strict-Transport-Security", "max-age=31536000");
  if (path.startsWith("/api/") && !h.has("Cache-Control")) h.set("Cache-Control", "no-store");
  return res;
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// Served with a content version in the query (see servePage) so they can be
// cached forever: a new build changes the version, and with it the URL.
const VERSIONED_ASSETS = new Set(["/styles.css", "/app.js"]);

// Vendored and never edited in place (a replacement gets a new filename), so
// repeat loads skip revalidation.
const cacheControl = (path: string) =>
  path.startsWith("/fonts/") || path === "/Sortable.min.js" ? "public, max-age=31536000, immutable"
  : path === "/planning.png" ? "public, max-age=86400, stale-while-revalidate=604800"
  : "no-cache";

// dist/ only changes with a new build, which restarts the server, so the shell
// is rewritten once at startup — versioned asset URLs set, markers where the
// per-request parts go — and split there. A page load is then plain string
// concatenation.
const version = async (p: string) => Bun.hash(await Bun.file(join(DIST, p)).arrayBuffer()).toString(36);
const cssUrl = `/styles.css?v=${await version("styles.css")}`;
const jsUrl = `/app.js?v=${await version("app.js")}`;
const [beforePreloads, beforeBoot, rest] = (await new HTMLRewriter()
  .on("head", { element: (el) => { el.append("<!--P-->", { html: true }); } })
  .on('link[rel="stylesheet"][href="/styles.css"]', { element: (el) => { el.setAttribute("href", cssUrl); } })
  .on('script[type="module"]', {
    element: (el) => { el.setAttribute("src", jsUrl); el.before("<!--B-->", { html: true }); },
  })
  .transform(new Response(Bun.file(join(DIST, "index.html"))))
  .text()).split(/<!--[PB]-->/);

// The page is assembled here rather than served as a static asset so the first
// paint needs no API round-trip: the data blob is inlined, and styles.css/app.js
// are linked under content-versioned URLs that the browser caches immutably —
// external rather than inlined so repeat loads re-download nothing and reuse the
// browser's compiled-code cache. The client keeps the board hidden until it has
// rendered from that data, so the first painted frame is the final one.
function servePage(req: Request): Response {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": CSP,
  };
  // A failed read yields `undefined`, which the client answers by fetching
  // /api/data itself.
  let data: Data | undefined, raw = "";
  try { data = getData(db); raw = getJson(db); } catch (e) { console.error("read", e); }
  // The page is a pure function of the data: built + compressed once per version.
  if (data && pageCache?.version === data.version) return encoded(req, pageCache.p, headers);

  const plan = data && (data.plans.find((p) => p.id === data.activePlanId) || data.plans[0]);
  const preloads: string[] = [];
  if (plan?.background) preloads.push(`<link rel="preload" as="image" href="${escapeAttr(plan.background)}"/>`);
  // Only images without a recorded size: those are what reveal() waits on. A
  // sized one has its box reserved, so it can arrive late without shifting
  // anything, and preloading it would only take bandwidth from the fonts.
  for (const list of plan?.lists ?? []) {
    for (const e of list.entries ?? []) {
      if (e.image && !e.imageSize && isImageId(e.image)) {
        preloads.push(`<link rel="preload" as="image" href="/api/img/${e.image}"/>`);
      }
    }
  }
  // `<` escaped so nothing in an entry's text can close the script element.
  const boot = data === undefined ? "" :
    `<script id="boot" type="application/json">${raw.replace(/</g, "\\u003c")}</script>`;

  const p = { raw: new TextEncoder().encode(beforePreloads + preloads.join("") + beforeBoot + boot + rest) };
  if (data) pageCache = { version: data.version, p };
  return encoded(req, p, headers);
}

// dist/ is fixed for the process lifetime, so what exists (and its precompressed
// copies) is looked up once per path; later requests touch no filesystem
// metadata. Misses are remembered too (bounded by the paths actually asked).
type Asset = { f: ReturnType<typeof Bun.file>; br: ReturnType<typeof Bun.file> | null; gz: ReturnType<typeof Bun.file> | null } | null;
const assets = new Map<string, Asset>();
const MAX_MISSES = 256;
let misses = 0;
async function lookupAsset(file: string): Promise<Asset> {
  if (assets.has(file)) return assets.get(file)!;
  const f = Bun.file(file);
  const pre = async (ext: string) => { const p = Bun.file(file + ext); return (await p.exists()) ? p : null; };
  const a: Asset = (await f.exists()) ? { f, br: await pre(".br"), gz: await pre(".gz") } : null;
  if (a || misses++ < MAX_MISSES) assets.set(file, a);
  return a;
}

async function serveAsset(req: Request, path: string, versioned: boolean): Promise<Response> {
  const file = resolve(DIST, "." + path);
  if (!file.startsWith(DIST + "/")) return new Response(null, { status: 404 });
  const a = await lookupAsset(file);
  if (!a) return new Response(null, { status: 404 });
  const headers: Record<string, string> = {
    "Content-Type": a.f.type,
    "Cache-Control": versioned ? "public, max-age=31536000, immutable" : cacheControl(path),
  };
  // Prebuilt by build.ts for files it found worth compressing.
  const enc = pickEncoding(req);
  const pre = enc === "br" ? a.br : enc === "gzip" ? a.gz : null;
  if (a.br || a.gz) headers.Vary = "Accept-Encoding";
  if (pre) headers["Content-Encoding"] = enc!;
  return new Response(req.method === "HEAD" ? null : pre ?? a.f, { headers });
}

async function route(req: Request, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === "/" && (req.method === "GET" || req.method === "HEAD")) return servePage(req);

  if (path === "/api/img" || path.startsWith("/api/img/")) {
    return handleImage(req, path.slice("/api/img/".length));
  }

  if (path === "/api/data") {
    if (req.method === "GET") {
      // A refresh that already holds the current version gets nothing back.
      if (req.headers.get("X-Plan-Version") === String(getData(db).version)) return new Response(null, { status: 304 });
      const version = getData(db).version;
      if (dataCache?.version !== version) dataCache = { version, p: { raw: new TextEncoder().encode(getJson(db)) } };
      return encoded(req, dataCache.p, { "Content-Type": "application/json" });
    }
    if (req.method === "PUT") {
      let body: Data;
      try { body = (await req.json()) as Data; } catch { return json({ error: "bad body" }, { status: 400 }); }
      try { return saveData(body, req.headers.get("X-Plan-Version")); } catch (e) {
        dropCache();
        return json({ error: (e as Error).message }, { status: 400 });
      }
    }
    return new Response(null, { status: 405 });
  }

  // Read-only calendar feed of dated entries; reminders = its VALARMs (calendar app fires them).
  if (path === "/api/cal.ics" && (req.method === "GET" || req.method === "HEAD")) {
    const data = getData(db);
    if (icsCache?.version !== data.version) icsCache = { version: data.version, body: buildIcs(data) };
    return new Response(req.method === "HEAD" ? null : icsCache.body, {
      headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  if (path.startsWith("/api/")) return new Response(null, { status: 404 });

  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
  return serveAsset(req, path, VERSIONED_ASSETS.has(path) && url.searchParams.has("v"));
}

Bun.serve({
  hostname: "127.0.0.1",
  port: 8787,
  maxRequestBodySize: MAX_IMAGE_BYTES + 1024 * 1024,
  async fetch(req) {
    const url = new URL(req.url);
    return harden(await route(req, url), url.pathname);
  },
  error(e) {
    console.error(e);
    return new Response(null, { status: 500 });
  },
});
