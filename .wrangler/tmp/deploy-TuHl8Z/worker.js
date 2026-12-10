var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/auth.ts
var enc = new TextEncoder();
async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(sha256Hex, "sha256Hex");
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
__name(constantTimeEqual, "constantTimeEqual");
async function hmacHex(secretHex, message) {
  const keyBytes = new Uint8Array(secretHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hmacHex, "hmacHex");
var COOKIE_NAME = "session";
var SESSION_PAYLOAD = "v1";
async function buildSessionCookie(secretHex, secure) {
  const token = await hmacHex(secretHex, SESSION_PAYLOAD);
  const flags = `HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=31536000000`;
  return `${COOKIE_NAME}=${token}; ${flags}`;
}
__name(buildSessionCookie, "buildSessionCookie");
function readCookie(req, name) {
  const header = req.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
__name(readCookie, "readCookie");
async function verifyRequest(req, secretHex) {
  const token = readCookie(req, COOKIE_NAME);
  if (!token) return false;
  const expected = await hmacHex(secretHex, SESSION_PAYLOAD);
  return constantTimeEqual(token, expected);
}
__name(verifyRequest, "verifyRequest");
async function checkPassword(password, expectedHashHex) {
  const actual = await sha256Hex(password);
  return constantTimeEqual(actual, expectedHashHex);
}
__name(checkPassword, "checkPassword");

// src/plan-store.ts
var DATA_KEY = "data";
function seed() {
  const id = crypto.randomUUID();
  return { activePlanId: id, plans: [{ id, name: "Plan", lists: [] }], version: 1 };
}
__name(seed, "seed");
async function getData(kv) {
  const stored = await kv.get(DATA_KEY, "json");
  if (stored && Array.isArray(stored.plans) && stored.plans.length > 0) {
    if (typeof stored.version !== "number") stored.version = 1;
    return stored;
  }
  const fresh = seed();
  await kv.put(DATA_KEY, JSON.stringify(fresh));
  return fresh;
}
__name(getData, "getData");
async function putData(kv, data) {
  if (!data || !Array.isArray(data.plans)) throw new Error("invalid data");
  if (!data.plans.some((p) => p.name === "Plan")) throw new Error("default plan 'Plan' is required");
  await kv.put(DATA_KEY, JSON.stringify(data));
}
__name(putData, "putData");

// worker.ts
var RL_MAX = 3;
var RL_WINDOW_MS = 60 * 60 * 1e3;
function clientIp(req) {
  return req.headers.get("CF-Connecting-IP") || "unknown";
}
__name(clientIp, "clientIp");
async function rateLimit(env, ip) {
  const key = `rl:auth:${ip}`;
  const now = Date.now();
  const raw = await env.PLAN_KV.get(key);
  let rec = raw ? JSON.parse(raw) : null;
  if (!rec || now >= rec.resetAt) rec = { count: 0, resetAt: now + RL_WINDOW_MS };
  if (rec.count >= RL_MAX) return { ok: false, retryAfter: Math.ceil((rec.resetAt - now) / 1e3) };
  rec.count += 1;
  const ttl = Math.max(60, Math.ceil((rec.resetAt - now) / 1e3));
  await env.PLAN_KV.put(key, JSON.stringify(rec), { expirationTtl: ttl });
  return { ok: true, retryAfter: 0 };
}
__name(rateLimit, "rateLimit");
async function verifyTurnstile(token, secret, ip) {
  if (!token) return false;
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip && ip !== "unknown") form.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: form
  });
  if (!res.ok) return false;
  const data = await res.json();
  return data.success === true;
}
__name(verifyTurnstile, "verifyTurnstile");
var json = /* @__PURE__ */ __name((body, init = {}) => new Response(JSON.stringify(body), {
  ...init,
  headers: { "Content-Type": "application/json", ...init.headers || {} }
}), "json");
async function getSecret(env) {
  return env.PLAN_KV.get("auth:secret");
}
__name(getSecret, "getSecret");
async function getHash(env) {
  return env.PLAN_KV.get("auth:hash");
}
__name(getHash, "getHash");
async function handleAuth(req, env) {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const [hash, secret] = await Promise.all([getHash(env), getSecret(env)]);
  if (!hash || !secret || !env.TURNSTILE_SECRET) return json({ error: "server not initialized" }, { status: 503 });
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad body" }, { status: 400 });
  }
  if (typeof body.password !== "string") return json({ error: "bad body" }, { status: 400 });
  const ip = clientIp(req);
  const token = typeof body.turnstile === "string" ? body.turnstile : "";
  if (!await verifyTurnstile(token, env.TURNSTILE_SECRET, ip)) {
    return json({ error: "challenge failed" }, { status: 403 });
  }
  const rl = await rateLimit(env, ip);
  if (!rl.ok) {
    return json({ error: "too many attempts" }, { status: 429, headers: { "Retry-After": String(rl.retryAfter) } });
  }
  if (!await checkPassword(body.password, hash)) {
    return json({ error: "invalid" }, { status: 401 });
  }
  const secure = new URL(req.url).protocol === "https:";
  return new Response(null, {
    status: 204,
    headers: { "Set-Cookie": await buildSessionCookie(secret, secure) }
  });
}
__name(handleAuth, "handleAuth");
async function requireAuth(req, env) {
  const secret = await getSecret(env);
  if (!secret) return false;
  return verifyRequest(req, secret);
}
__name(requireAuth, "requireAuth");
var worker_default = {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/api/auth") return handleAuth(req, env);
    if (path.startsWith("/api/")) {
      if (!await requireAuth(req, env)) return new Response(null, { status: 401 });
      if (path === "/api/me") return new Response(null, { status: 204 });
      if (path === "/api/data") {
        if (req.method === "GET") return json(await getData(env.PLAN_KV));
        if (req.method === "PUT") {
          let body;
          try {
            body = await req.json();
          } catch {
            return json({ error: "bad body" }, { status: 400 });
          }
          const current = await getData(env.PLAN_KV);
          const expected = req.headers.get("X-Plan-Version");
          if (expected !== null && expected !== String(current.version)) {
            return json(current, { status: 409, headers: { "X-Plan-Version": String(current.version) } });
          }
          const next = { ...body, version: current.version + 1 };
          try {
            await putData(env.PLAN_KV, next);
          } catch (e) {
            return json({ error: e.message }, { status: 400 });
          }
          return new Response(null, { status: 204, headers: { "X-Plan-Version": String(next.version) } });
        }
        return new Response(null, { status: 405 });
      }
      return new Response(null, { status: 404 });
    }
    return env.ASSETS.fetch(req);
  }
};
export {
  worker_default as default
};
//# sourceMappingURL=worker.js.map
