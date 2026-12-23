// Smart SOS — admin backend
// - Postgres (DATABASE_URL) for admins, partner keys, sessions, media metadata
// - Media files (audio/video) stay on disk under DATA_DIR
// - Env superadmin (ADMIN_USER/ADMIN_PASSWORD) + DB 2nd-level admins
// - Partner API (/api/partner/v1) with dashboard-managed keys + realtime feed for partner websites
// - LiveKit token mint (device/PWA publishes; admin subscribes)

import express from "express";
import cookieParser from "cookie-parser";
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { AccessToken, RoomServiceClient, WebhookReceiver } from "livekit-server-sdk";
import multer from "multer";
import { spawn } from "node:child_process";
import os from "node:os";
import * as db from "./db.js";
import { getClientLimits, getCurrentMonthUsage, incrementUsage, periodFor, dateStr, addDaysStr } from "./billing.js";
import { sendMail, smtpConfigured, smtpHint } from "./smtp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 7474;
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin";
const SESSION_SECRET = process.env.SESSION_SECRET || "demo-secret";
const LIVEKIT_URL = process.env.LIVEKIT_URL || "wss://1v.collab.name.ng";
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || "devkey";
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || "secret";
// D: short-lived LiveKit JWTs; clients renew via /livekit/publisher|viewer while session is active.
const LIVEKIT_TOKEN_TTL = Math.max(60, Math.min(7200, parseInt(process.env.LIVEKIT_TOKEN_TTL_SECONDS || "900", 10) || 900));
const LIVEKIT_HTTP_URL = (process.env.LIVEKIT_HTTP_URL || LIVEKIT_URL).replace(/^ws/, "http");
const roomSvc = new RoomServiceClient(LIVEKIT_HTTP_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
const lkWebhook = new WebhookReceiver(LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
// B: room name carries a random per-session epoch; rotated on end so old JWTs point at a dead name.
const newRoomName = (id) => "sos-" + id + "-" + crypto.randomBytes(6).toString("hex");
const retiredRooms = new Set();

const DATA_DIR = process.env.DATA_DIR || "/data";
const AUDIO_DIR = path.join(DATA_DIR, "audio");
const VIDEO_DIR = path.join(DATA_DIR, "video");
for (const d of [DATA_DIR, AUDIO_DIR, VIDEO_DIR]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch (e) { console.error("mkdir failed for", d, e.message); }
}

const MAX_LOCATIONS = 500;
const MAX_NEARBY = 25;
const ROOT_ID = "root";

// =====================================================================
// crypto helpers
// =====================================================================
const hex = (n) => crypto.randomBytes(n).toString("hex");
const sha256 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 });
  return "scrypt$" + salt.toString("hex") + "$" + h.toString("hex");
}
function checkPassword(pw, stored) {
  try {
    const [alg, salt, h] = String(stored).split("$");
    if (alg !== "scrypt") return false;
    const got = crypto.scryptSync(String(pw), Buffer.from(salt, "hex"), 64, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(got, Buffer.from(h, "hex"));
  } catch { return false; }
}
const ENC_KEY = crypto.createHash("sha256").update(SESSION_SECRET + "|ssos-key-enc").digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const enc = Buffer.concat([c.update(String(text), "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
function decrypt(blob) {
  try {
    const [iv, tag, enc] = String(blob).split(".").map((x) => Buffer.from(x, "base64"));
    const d = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch { return null; }
}
function slugify(v) { return String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "partner"; }
const genApiKey = (slug) => "ssos_live_" + slugify(slug).replace(/-/g, "").slice(0, 20) + "_" + hex(16);
const genReadToken = () => "ssos_pub_" + hex(12);
const genWebhookSecret = () => "whsec_" + hex(24);
const keyPrefix = (k) => k.slice(0, k.lastIndexOf("_") + 7) + "…";

// =====================================================================
// boot: DB, legacy import, load state
// =====================================================================
await db.initDb(process.env.DATABASE_URL);

function envPartnerKeys() {
  const out = [];
  const hooks = new Map();
  for (const part of String(process.env.PARTNER_WEBHOOK_URLS || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf("="); if (i > 0) hooks.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim());
  }
  const def = process.env.PARTNER_WEBHOOK_URL || "";
  for (const part of String(process.env.PARTNER_API_KEYS || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    const partner = i > 0 ? part.slice(0, i).trim().toLowerCase() : "partner";
    out.push({ partner, key: i > 0 ? part.slice(i + 1).trim() : part });
  }
  const smartKey = process.env.SMART_API_KEY || process.env.SAFE_CORPS_API_KEY;
  if (smartKey) out.push({ partner: "smart", key: smartKey.trim() });
  for (const k of out) k.webhook = hooks.get(k.partner) || def || null;
  return out;
}
await db.legacyImport({
  dataDir: DATA_DIR,
  envKeys: envPartnerKeys(),
  force: process.env.MIGRATE_LEGACY === "1",
  // Imported keys: webhook secret = the old API key so existing webhook signature checks keep working.
  makeKeyRow: (k) => ({ prefix: keyPrefix(k.key.includes("_") ? k.key : "legacy_" + k.key), enc: encrypt(k.key),
    orgName: k.partner === "smart" ? "Smart" : k.partner, webhookSecret: k.key, readToken: genReadToken() }),
});
await db.reconcileBilling();

const sessions = await db.loadSessions();
console.log("Loaded " + sessions.size + " session(s) from Postgres");

// ---- partner keys cache (reloaded on every mutation) ----
let keysById = new Map(), keysByHash = new Map();
async function reloadKeys() {
  const r = await db.q("SELECT * FROM partner_keys WHERE deleted_at IS NULL");
  keysById = new Map(); keysByHash = new Map();
  for (const k of r.rows) { keysById.set(k.id, k); keysByHash.set(k.key_hash, k); }
}
await reloadKeys();
const pendingLastUsed = new Map();
setInterval(() => {
  for (const [id, ts] of pendingLastUsed) db.q("UPDATE partner_keys SET last_used_at=to_timestamp($2/1000.0) WHERE id=$1", [id, ts]).catch(() => {});
  pendingLastUsed.clear();
}, 30000).unref();

// ---- write-through persistence ----
function persist(s) { return db.upsertSession(s).catch((e) => console.error("persist failed", s.id, e.message)); }
const bg = (p) => p.catch((e) => console.error("db write failed", e.message));

// =====================================================================
// billing: plans, usage, enforcement
// =====================================================================
const GB = 1024 * 1024 * 1024;
function clientActiveCount(clientId) {
  let n = 0;
  for (const s of sessions.values()) {
    if (!s.active) continue;
    const k = s.keyId && keysById.get(s.keyId);
    if (k && k.client_id === clientId) n++;
  }
  return n;
}
async function distinctDeviceIds(clientId, periodStart) {
  const r = await db.q(`SELECT DISTINCT s.device_id FROM sessions s JOIN partner_keys k ON k.id=s.key_id
    WHERE k.client_id=$1 AND s.device_id IS NOT NULL AND s.started_at >= extract(epoch from $2::date::timestamptz)*1000`, [clientId, periodStart]);
  return r.rows.map((x) => x.device_id);
}
async function evaluateBilling(key, kind, opts = {}) {
  if (!key?.client_id) return { deny: { status: 403, body: { error: "no_client_linked", message: "This API key is not linked to a client account." } } };
  const cr = await db.q("SELECT id,status,name,overage_enabled FROM clients WHERE id=$1", [key.client_id]);
  const client = cr.rows[0];
  if (!client || client.status !== "active") return { deny: { status: 402, body: { error: "client_suspended", message: "This client account is suspended or inactive. Contact support." } } };
  if (kind === "continue") return { clientId: key.client_id, client };
  const plan = await getClientLimits(key.client_id);
  if (!plan) return { deny: { status: 402, body: { error: "plan_expired_or_missing", message: "No active subscription. Contact support to renew or upgrade." } } };
  const usage = await getCurrentMonthUsage(key.client_id);
  const limits = plan.limits;
  const overageOn = !!client.overage_enabled;
  const charge = { sessions: 0, devices: 0, amount: 0 };
  const deny = (status, error, message) => ({ deny: { status, body: { error, message, usage, limits } } });
  if (kind === "sos") {
    // An active duplicate (same external_ref) can still renew tokens without counting as a new SOS.
    const ext = opts.externalRef;
    if (ext) {
      for (const s of sessions.values()) {
        if (s.keyId === key.id && s.externalRef === ext && s.active) return { clientId: key.client_id, client, plan, usage, overage: null, duplicateRenewal: true };
      }
    }
    if (usage.sessions_count >= limits.maxSessions) {
      if (overageOn) { charge.sessions += 1; charge.amount += limits.overageSessionPrice; }
      else return deny(402, "session_limit_reached", `Monthly session limit (${limits.maxSessions}) reached.`);
    }
    if (clientActiveCount(key.client_id) >= limits.maxConcurrent) {
      if (overageOn) { charge.amount += limits.overageSessionPrice; }
      else return deny(429, "concurrent_limit", "Too many concurrent SOS sessions.");
    }
    const devId = String(opts.deviceId || "unknown-device").slice(0, 128);
    const devs = await distinctDeviceIds(key.client_id, usage.period_start);
    if (!devs.includes(devId) && devs.length >= limits.maxDevices) {
      if (overageOn) { charge.devices += 1; charge.amount += limits.overageDevicePrice; }
      else return deny(402, "device_limit_reached", `Monthly device limit (${limits.maxDevices}) reached.`);
    }
    if (usage.storage_bytes >= limits.maxStorageGb * GB && !overageOn) return deny(402, "storage_limit_reached", "Storage limit exceeded.");
  }
  if (kind === "media") {
    if (usage.storage_bytes >= limits.maxStorageGb * GB && !overageOn) return deny(402, "storage_limit_reached", "Storage limit exceeded.");
  }
  return { clientId: key.client_id, client, plan, usage, overage: overageOn ? charge : null };
}
function billingGuard(kind) {
  return async (req, res, next) => {
    const ev = await evaluateBilling(req.key, kind, {
      externalRef: req.body?.external_ref ? String(req.body.external_ref).slice(0, 128) : null,
      deviceId: req.body?.device_id,
    });
    if (ev.deny) return res.status(ev.deny.status).json(ev.deny.body);
    req.clientPlan = ev.plan || null;
    req.clientUsage = ev.usage || null;
    req.clientId = ev.clientId;
    req.billingOverage = ev.overage || null;
    next();
  };
}
async function sessionMediaBilling(s) {
  const k = s?.keyId && keysById.get(s.keyId);
  if (!k) return null;
  return await evaluateBilling(k, "media");
}
// Record a freeze/limit rejection in partner_activity for non-partner routes (PWA, device uploads).
function logBillingDeny(key, endpoint, deny, sessionId = null) {
  if (!key?.id || !deny) return;
  const body = deny.body || {};
  const detail = ERR_HINTS[body.error] || body.message || "Blocked by billing";
  bg(db.q("INSERT INTO partner_activity(key_id,method,endpoint,session_id,status,ip,error,detail) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [key.id, "POST", String(endpoint).slice(0, 200), sessionId, deny.status, null, body.error || null, String(detail).slice(0, 300)]));
}
const fmtGb = (b) => { b = Number(b || 0); const gb = b / GB; return gb >= 1 ? gb.toFixed(1) + " GB" : (b / 1048576).toFixed(1) + " MB"; };
async function recordSessionCreated(key, s, overage = null) {
  if (!key?.client_id) return;
  try {
    const { period_start } = periodFor();
    const devs = await distinctDeviceIds(key.client_id, period_start);
    await incrementUsage(key.client_id, {
      sessions: 1, devices: devs.length, concurrentPeak: clientActiveCount(key.client_id),
      overageSessions: overage?.sessions || 0, overageDevices: overage?.devices || 0, overageAmount: overage?.amount || 0,
    });
    await checkUsageWarnings(key.client_id);
  } catch (e) { console.error("usage record failed", e.message); }
}
async function recordStorageUsage(key, bytes) {
  if (!key?.client_id || !bytes) return;
  try {
    const plan = await getClientLimits(key.client_id);
    if (!plan) return;
    const usage = await getCurrentMonthUsage(key.client_id);
    let overageStorageBytes = 0, overageAmount = 0;
    const limitBytes = plan.limits.maxStorageGb * GB;
    if (usage.storage_bytes + bytes > limitBytes) {
      const cr = await db.q("SELECT overage_enabled FROM clients WHERE id=$1", [key.client_id]);
      if (cr.rows[0]?.overage_enabled) {
        const prevOver = Math.max(0, usage.storage_bytes - limitBytes);
        const newOver = Math.max(0, usage.storage_bytes + bytes - limitBytes);
        const blocks = (o) => (o <= 0 ? 0 : Math.ceil(o / GB));
        overageStorageBytes = Math.max(0, newOver - prevOver);
        overageAmount = Math.max(0, blocks(newOver) - blocks(prevOver)) * plan.limits.overageGbPrice;
      }
    }
    await incrementUsage(key.client_id, { overageStorageBytes, overageAmount });
    await checkUsageWarnings(key.client_id);
  } catch (e) { console.error("usage storage record failed", e.message); }
}

// ---------- 80% / 95% usage warnings (email + per-key webhook, deduped per period) ----------
const FAKE_EMAIL_RE = /@(migrated\.local|clients\.smartsos\.local)$/i;
async function notifyUsageThreshold(client, plan, usage, m, pct, threshold) {
  const period = periodFor();
  const channels = [];
  if (smtpConfigured() && client.email && !FAKE_EMAIL_RE.test(client.email)) channels.push("email");
  const hooks = (await db.q("SELECT * FROM partner_keys WHERE client_id=$1 AND deleted_at IS NULL AND enabled=true AND webhook_url IS NOT NULL AND webhook_url <> ''", [client.id])).rows;
  if (hooks.length) channels.push("webhook");
  if (!channels.length) return;
  const pctTxt = pct + "%";
  for (const channel of channels) {
    const ins = await db.q(`INSERT INTO billing_notifications(client_id, period_start, metric, threshold, channel, status)
      VALUES($1,$2,$3,$4,$5,'pending')
      ON CONFLICT (client_id, period_start, metric, threshold, channel) DO NOTHING RETURNING id`,
      [client.id, period.period_start, m.key, threshold, channel]);
    if (!ins.rowCount) continue;
    const nid = ins.rows[0].id;
    let status = "sent", detail = null;
    try {
      if (channel === "email") {
        const subject = `Smart SOS usage warning: ${m.label} at ${pctTxt} of ${plan.plan.package.name} limit`;
        const lines = [
          `Hello ${client.name},`,
          "",
          `Your Smart SOS account has reached ${pctTxt} of its ${threshold}% warning level.`,
          "",
          `Package: ${plan.plan.package.name} ($ ${plan.plan.package.priceMonthly}/mo)`,
          `Metric: ${m.label}`,
          `Used: ${m.fmt(m.used)} of ${m.fmt(m.max)} (${pctTxt})`,
          `Period: ${period.period_start} to ${period.period_end}`,
          `Subscription ends: ${plan.plan.endDate}`,
          "",
          client.overage_enabled
            ? "Overage mode is ON. Usage above the plan limit is charged as extra. Upgrade to avoid extra charges."
            : "When usage reaches the limit, new requests are blocked until the next month or until you upgrade.",
          "",
          "Contact Smart SOS support to upgrade your package.",
        ];
        await sendMail({ to: client.email, subject, text: lines.join("\n") });
      } else {
        const payload = { ts: Date.now(), event: "usage.warning", clientId: client.id, clientName: client.name,
          metric: m.key, label: m.label, threshold, percent: pct, used: m.used, limit: m.max,
          package: plan.plan.package.name, period, subscriptionEnd: plan.plan.endDate, overageEnabled: !!client.overage_enabled };
        const results = [];
        for (const k of hooks) results.push(await sendWebhook(k, k.webhook_url, "usage.warning", payload));
        const okCount = results.filter((r) => r.ok).length;
        if (!okCount) { status = "failed"; detail = results.map((r) => r.error || r.status || "error").join("; ").slice(0, 300); }
      }
    } catch (e) { status = "failed"; detail = String(e.message || e).slice(0, 300); }
    await db.q("UPDATE billing_notifications SET status=$2, detail=$3 WHERE id=$1", [nid, status, detail]).catch(() => {});
    if (status === "failed") console.error("usage warning failed", client.id, m.key, threshold, channel, detail);
  }
}
async function checkUsageWarnings(clientId) {
  try {
    const cr = await db.q("SELECT * FROM clients WHERE id=$1", [clientId]);
    const client = cr.rows[0];
    if (!client || client.status !== "active") return;
    const plan = await getClientLimits(clientId);
    if (!plan) return;
    const usage = await getCurrentMonthUsage(clientId);
    const limits = plan.limits;
    const keyCount = (await db.q("SELECT count(*)::int AS n FROM partner_keys WHERE client_id=$1 AND deleted_at IS NULL", [clientId])).rows[0]?.n || 0;
    const devs = await distinctDeviceIds(clientId, usage.period_start);
    const num = (v) => String(v);
    const metrics = [
      { key: "sessions", label: "Sessions", used: usage.sessions_count, max: limits.maxSessions, fmt: num },
      { key: "storage", label: "Storage", used: usage.storage_bytes, max: limits.maxStorageGb * GB, fmt: fmtGb },
      { key: "devices", label: "Devices", used: devs.length, max: limits.maxDevices, fmt: num },
      { key: "api_keys", label: "API keys", used: keyCount, max: limits.maxApiKeys, fmt: num },
      { key: "concurrent", label: "Concurrent SOS", used: usage.concurrent_peak, max: limits.maxConcurrent, fmt: num },
    ];
    for (const m of metrics) {
      if (!(Number(m.max) > 0)) continue;
      const pct = Math.round(100 * Number(m.used) / Number(m.max));
      if (pct < 80) continue;
      for (const threshold of [80, 95]) {
        if (pct >= threshold) await notifyUsageThreshold(client, plan, usage, m, pct, threshold);
      }
    }
  } catch (e) { console.error("usage warning check failed", e.message); }
}

// ---------- nightly media retention cleanup ----------
async function runMediaCleanup(trigger = "scheduled") {
  const started = Date.now();
  const rows = (await db.q(`SELECT m.session_id, m.kind, m.rel_path, m.name, m.bytes, s.started_at, k.client_id,
      COALESCE((SELECT p.media_retention_days FROM client_subscriptions cs JOIN packages p ON p.id=cs.package_id
        WHERE cs.client_id=k.client_id AND cs.status IN ('active','pending') AND cs.start_date <= CURRENT_DATE AND cs.end_date >= CURRENT_DATE
        ORDER BY cs.end_date DESC LIMIT 1), NULL) AS retention_days
    FROM media_files m
    JOIN sessions s ON s.id=m.session_id
    LEFT JOIN partner_keys k ON k.id=s.key_id`)).rows;
  const now = Date.now(), DAY = 86400000;
  let deleted = 0, bytesFreed = 0, skipped = 0;
  const affectedClients = new Set(), touchedSessions = new Set();
  for (const r of rows) {
    if (r.retention_days == null || !r.started_at) { skipped++; continue; }
    if (Number(r.started_at) + Number(r.retention_days) * DAY >= now) continue;
    const rel = String(r.rel_path || "");
    if (!/^(audio|video)\//.test(rel) || rel.includes("..")) { skipped++; continue; }
    try { await fsp.unlink(path.join(DATA_DIR, rel)); } catch (e) { if (e.code !== "ENOENT") console.error("cleanup unlink failed", rel, e.message); }
    await db.q("DELETE FROM media_files WHERE session_id=$1 AND rel_path=$2", [r.session_id, rel]);
    deleted++; bytesFreed += Number(r.bytes || 0);
    if (r.client_id) affectedClients.add(r.client_id);
    touchedSessions.add(r.session_id);
    const s = sessions.get(r.session_id);
    if (s) {
      const listKey = r.kind === "video" ? "videoFiles" : "audioFiles";
      if (Array.isArray(s[listKey])) s[listKey] = s[listKey].filter((n) => n !== r.name);
    }
  }
  for (const sid of touchedSessions) {
    for (const dir of [sessionAudioDir(sid), sessionVideoDir(sid)]) { try { await fsp.rmdir(dir); } catch {} }
  }
  for (const cid of affectedClients) {
    const m = await db.q(`SELECT COALESCE(sum(m.bytes),0)::bigint AS bytes FROM media_files m
      JOIN sessions s ON s.id=m.session_id JOIN partner_keys k ON k.id=s.key_id
      WHERE k.client_id=$1`, [cid]);
    await db.q("UPDATE client_usage SET storage_bytes=$2, updated_at=now() WHERE client_id=$1 AND period_start=date_trunc('month', CURRENT_DATE)::date", [cid, Number(m.rows[0]?.bytes || 0)]);
  }
  const result = { at: new Date().toISOString(), trigger, scanned: rows.length, deleted, bytesFreed, skipped, ms: Date.now() - started };
  await db.setMeta("media_cleanup_last", result.at);
  await db.setMeta("media_cleanup_last_result", JSON.stringify(result));
  console.log("media cleanup:", JSON.stringify(result));
  return result;
}
const CLEANUP_HOUR = Math.max(0, Math.min(23, Number(process.env.MEDIA_CLEANUP_HOUR ?? 2) || 0));
async function maybeRunNightlyCleanup() {
  if (/^(0|false|no|off)$/i.test(String(process.env.MEDIA_CLEANUP_ENABLED ?? "1"))) return;
  try {
    const last = await db.getMeta("media_cleanup_last");
    const lastDay = last ? dateStr(new Date(last)) : null;
    if (lastDay === dateStr()) return;
    if (new Date().getHours() < CLEANUP_HOUR) return;
    await runMediaCleanup("scheduled");
  } catch (e) { console.error("nightly media cleanup failed", e.message); }
}
setInterval(() => { maybeRunNightlyCleanup(); }, 30 * 60 * 1000).unref();
setTimeout(() => { maybeRunNightlyCleanup(); }, 5000).unref();

// =====================================================================
// auth
// =====================================================================
const rootPwv = () => sha256(ADMIN_USER + "\0" + ADMIN_PASSWORD).slice(0, 12);
function signCookie(obj) {
  const v = Buffer.from(JSON.stringify(obj)).toString("base64url");
  return v + "." + crypto.createHmac("sha256", SESSION_SECRET).update(v).digest("hex");
}
function readCookie(raw) {
  if (!raw) return null;
  const i = raw.lastIndexOf("."); if (i < 0) return null;
  const v = raw.slice(0, i);
  if (!safeEq(crypto.createHmac("sha256", SESSION_SECRET).update(v).digest("hex"), raw.slice(i + 1))) return null;
  try { return JSON.parse(Buffer.from(v, "base64url").toString()); } catch { return null; }
}
async function adminFromCookie(raw) {
  const c = readCookie(raw); if (!c) return null;
  if (c.u === ROOT_ID) return c.v === rootPwv() ? { id: ROOT_ID, username: ADMIN_USER, role: "super", email: null } : null;
  const r = await db.q("SELECT id,username,email,pw_version,disabled,role FROM admins WHERE id=$1 AND deleted_at IS NULL", [c.u]).catch(() => ({ rows: [] }));
  const a = r.rows[0];
  if (!a || a.disabled || String(a.pw_version) !== String(c.v)) return null;
  return { id: a.id, username: a.username, email: a.email, role: a.role === "client" ? "client" : "admin" };
}
async function requireAdmin(req, res, next) {
  const a = await adminFromCookie(req.cookies?.sg_session);
  if (!a) return res.status(401).json({ error: "unauthorized" });
  req.admin = a; next();
}
function requireSuper(req, res, next) {
  if (req.admin?.role !== "super") return res.status(403).json({ error: "superadmin_only" });
  next();
}
const isSuper = (a) => a?.role === "super";
function canSee(a, s) { if (!a || !s) return false; return isSuper(a) || (!!s.ownerAdminId && s.ownerAdminId === a.id); }
function canSeeKey(a, k) { return isSuper(a) || (k.owner_admin_id && k.owner_admin_id === a.id); }

const app = express();
app.set("trust proxy", true);
// LiveKit server webhook (defense in depth): any join/room start for a room that isn't the
// current room of an ACTIVE session is torn down immediately.
app.post("/api/livekit/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  let ev;
  try { ev = await lkWebhook.receive(req.body.toString("utf8"), req.get("Authorization")); }
  catch { return res.status(401).json({ error: "bad_signature" }); }
  res.json({ ok: true });
  const room = ev?.room?.name;
  if (!room || !/^sos-/.test(room)) return;
  if (["room_started", "participant_joined"].includes(ev.event) && !isLiveRoom(room)) {
    console.warn("livekit: tearing down unauthorized room", room, ev.event);
    lkDeleteRoom(room);
  }
});
app.use(express.json({ limit: "256kb" }));
app.use(cookieParser());
// Express 4: forward async handler rejections to the error middleware
for (const m of ["get", "post", "patch", "delete"]) {
  const orig = app[m].bind(app);
  app[m] = (route, ...fns) => (fns.length ? orig(route, ...fns.map((fn) => (fn.length <= 3 ? (req, res, next) => { try { const r = fn(req, res, next); if (r && r.catch) r.catch(next); } catch (e) { next(e); } } : fn))) : orig(route));
}
process.on("unhandledRejection", (e) => console.error("unhandledRejection", e?.message || e));

const COOKIE_OPTS = { httpOnly: true, sameSite: "lax", maxAge: 12 * 3600 * 1000 };
app.post("/api/login", async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== "string" || typeof password !== "string") return res.status(400).json({ error: "bad request" });
  if (safeEq(username, ADMIN_USER) && safeEq(password, ADMIN_PASSWORD)) {
    res.cookie("sg_session", signCookie({ u: ROOT_ID, v: rootPwv() }), COOKIE_OPTS);
    return res.json({ ok: true, role: "super" });
  }
  const r = await db.q("SELECT * FROM admins WHERE deleted_at IS NULL AND (lower(username)=lower($1) OR lower(email)=lower($1))", [username.trim()]);
  const a = r.rows[0];
  if (a && !a.disabled && checkPassword(password, a.pass_hash)) {
    res.cookie("sg_session", signCookie({ u: a.id, v: a.pw_version }), COOKIE_OPTS);
    return res.json({ ok: true, role: a.role === "client" ? "client" : "admin" });
  }
  res.status(401).json({ error: "bad credentials" });
});
app.post("/api/logout", (req, res) => { res.clearCookie("sg_session"); res.json({ ok: true }); });
app.get("/api/me", requireAdmin, (req, res) => res.json({ id: req.admin.id, user: req.admin.username, username: req.admin.username, email: req.admin.email, role: req.admin.role, host: req.protocol + "://" + req.get("host") }));

// ---- admins (superadmin manages) ----
const adminView = (a) => ({ id: a.id, username: a.username, email: a.email, role: a.role || "admin", disabled: a.disabled, createdAt: a.created_at, keyCount: Number(a.key_count || 0) });
app.get("/api/admins", requireAdmin, requireSuper, async (req, res) => {
  const r = await db.q("SELECT a.*, (SELECT count(*) FROM partner_keys k WHERE k.owner_admin_id=a.id AND k.deleted_at IS NULL) key_count FROM admins a WHERE a.deleted_at IS NULL AND a.role='admin' ORDER BY created_at");
  res.json({ admins: r.rows.map(adminView) });
});
app.post("/api/admins", requireAdmin, requireSuper, async (req, res) => {
  const username = String(req.body?.username || "").trim(), email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) return res.status(400).json({ error: "Username: 3–40 letters, digits, . _ -" });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Valid email required" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  if (username.toLowerCase() === ADMIN_USER.toLowerCase()) return res.status(409).json({ error: "Username taken" });
  try {
    const r = await db.q("INSERT INTO admins(username,email,pass_hash,role) VALUES($1,$2,$3,'admin') RETURNING *", [username, email, hashPassword(password)]);
    res.status(201).json({ admin: adminView(r.rows[0]) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: /email/.test(e.detail || e.constraint) ? "Email already used" : "Username taken" });
    throw e;
  }
});
app.post("/api/admins/:id/password", requireAdmin, requireSuper, async (req, res) => {
  const pw = String(req.body?.password || "");
  if (pw.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  const r = await db.q("UPDATE admins SET pass_hash=$2, pw_version=pw_version+1 WHERE id=$1 RETURNING id", [req.params.id, hashPassword(pw)]).catch(() => ({ rowCount: 0 }));
  if (!r.rowCount) return res.status(404).json({ error: "not found" });
  res.json({ ok: true });
});
app.patch("/api/admins/:id", requireAdmin, requireSuper, async (req, res) => {
  if (typeof req.body?.disabled !== "boolean") return res.status(400).json({ error: "disabled boolean required" });
  const r = await db.q("UPDATE admins SET disabled=$2, pw_version=pw_version+1 WHERE id=$1 RETURNING *", [req.params.id, req.body.disabled]).catch(() => ({ rowCount: 0 }));
  if (!r.rowCount) return res.status(404).json({ error: "not found" });
  res.json({ admin: adminView(r.rows[0]) });
});
app.delete("/api/admins/:id", requireAdmin, requireSuper, async (req, res) => {
  const id = req.params.id;
  // Soft-delete: admin row goes to trash; their keys + sessions move to the superadmin (owner NULL).
  // The moved ids are remembered in trash_meta so a restore can hand them back.
  const ex = await db.q("SELECT id FROM admins WHERE id=$1 AND deleted_at IS NULL", [id]).catch(() => ({ rowCount: 0 }));
  if (!ex.rowCount) return res.status(404).json({ error: "not found" });
  const kIds = (await db.q("SELECT id FROM partner_keys WHERE owner_admin_id=$1", [id])).rows.map((r) => r.id);
  const sIds = (await db.q("SELECT id FROM sessions WHERE owner_admin_id=$1", [id])).rows.map((r) => r.id);
  await db.q("UPDATE admins SET deleted_at=now(), pw_version=pw_version+1, trash_meta=$2 WHERE id=$1", [id, JSON.stringify({ keyIds: kIds, sessionIds: sIds })]);
  await db.q("UPDATE partner_keys SET owner_admin_id=NULL WHERE owner_admin_id=$1", [id]);
  await db.q("UPDATE sessions SET owner_admin_id=NULL WHERE owner_admin_id=$1", [id]);
  for (const s of sessions.values()) if (s.ownerAdminId === id) s.ownerAdminId = null;
  await reloadKeys();
  res.json({ ok: true, trashed: true });
});
app.post("/api/account/password", requireAdmin, async (req, res) => {
  if (isSuper(req.admin)) return res.status(400).json({ error: "The superadmin password can't be changed here." });
  const cur = String(req.body?.current || ""), next = String(req.body?.next || "");
  if (next.length < 8) return res.status(400).json({ error: "New password must be at least 8 characters" });
  const r = await db.q("SELECT pass_hash FROM admins WHERE id=$1", [req.admin.id]);
  if (!r.rows[0] || !checkPassword(cur, r.rows[0].pass_hash)) return res.status(403).json({ error: "Current password is incorrect" });
  const u = await db.q("UPDATE admins SET pass_hash=$2, pw_version=pw_version+1 WHERE id=$1 RETURNING pw_version", [req.admin.id, hashPassword(next)]);
  res.cookie("sg_session", signCookie({ u: req.admin.id, v: u.rows[0].pw_version }), COOKIE_OPTS);
  res.json({ ok: true });
});

// =====================================================================
// partner keys (dashboard)
// =====================================================================
async function keyView(k, a, adminNames) {
  const v = {
    id: k.id, orgName: k.org_name, partner: k.partner, keyPrefix: k.key_prefix, readToken: k.read_token, clientId: k.client_id || null,
    webhookUrl: k.webhook_url, allowedOrigins: k.allowed_origins || [], enabled: k.enabled, imported: k.imported,
    createdAt: k.created_at, lastUsedAt: pendingLastUsed.has(k.id) ? new Date(pendingLastUsed.get(k.id)) : k.last_used_at,
    sessionCount: [...sessions.values()].filter((s) => s.keyId === k.id).length,
    activeCount: [...sessions.values()].filter((s) => s.keyId === k.id && s.active).length,
  };
  if (isSuper(a)) v.createdBy = k.owner_admin_id ? (adminNames.get(k.owner_admin_id) || "deleted admin") : ADMIN_USER;
  return v;
}
async function adminNameMap() { return new Map((await db.q("SELECT id,username FROM admins")).rows.map((r) => [r.id, r.username])); }
function ownKey(req, res) {
  const k = keysById.get(req.params.id);
  if (!k || !canSeeKey(req.admin, k)) { res.status(404).json({ error: "not found" }); return null; }
  return k;
}
function cleanOrigins(v) {
  const arr = Array.isArray(v) ? v : String(v || "").split(/[\s,]+/);
  return arr.map((o) => String(o).trim().replace(/\/+$/, "")).filter((o) => o === "*" || /^https?:\/\/[^/\s]+$/.test(o)).slice(0, 20);
}
function cleanWebhook(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  if (!/^https:\/\/\S+$/.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(s)) throw Object.assign(new Error("Webhook must be an https:// URL"), { status: 400 });
  return s.slice(0, 500);
}

app.get("/api/keys", requireAdmin, async (req, res) => {
  const names = await adminNameMap();
  const list = [...keysById.values()].filter((k) => canSeeKey(req.admin, k)).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json({ keys: await Promise.all(list.map((k) => keyView(k, req.admin, names))) });
});
app.post("/api/keys", requireAdmin, async (req, res) => {
  const orgName = String(req.body?.orgName || "").trim().slice(0, 80);
  if (!orgName) return res.status(400).json({ error: "Organisation name required" });
  const partner = slugify(req.body?.partner || orgName);
  let webhookUrl; try { webhookUrl = cleanWebhook(req.body?.webhookUrl); } catch (e) { return res.status(400).json({ error: e.message }); }
  // Resolve the billing client for this key (all keys of one client share one quota pool).
  let client = null;
  let newClient = false;
  const wantedClient = String(req.body?.clientId || "");
  if (wantedClient) {
    if (!UUID_RE.test(wantedClient)) return res.status(400).json({ error: "Invalid client" });
    const cr = await db.q("SELECT * FROM clients WHERE id=$1", [wantedClient]);
    client = cr.rows[0] || null;
    if (!client || !clientVisible(req.admin, client)) return res.status(404).json({ error: "Client not found" });
  } else if (!isSuper(req.admin)) {
    const cr = await db.q("SELECT * FROM clients WHERE created_by=$1 ORDER BY created_at LIMIT 1", [req.admin.id]);
    client = cr.rows[0] || null;
    if (!client) {
      const kc = await db.q("SELECT client_id FROM partner_keys WHERE owner_admin_id=$1 AND client_id IS NOT NULL LIMIT 1", [req.admin.id]);
      if (kc.rows[0]) client = (await db.q("SELECT * FROM clients WHERE id=$1", [kc.rows[0].client_id])).rows[0] || null;
    }
    if (!client) {
      if (req.admin.role === "client") return res.status(403).json({ error: "client_not_linked", message: "This login is not linked to a client account. Ask the superadmin to link it." });
      const email = String(req.admin.email || (req.admin.username + "@client.local")).toLowerCase();
      try {
        const ins = await db.q("INSERT INTO clients(name,email,created_by,notes) VALUES($1,$2,$3,$4) RETURNING *", [orgName, email, req.admin.id, "Created with first API key"]);
        client = ins.rows[0]; newClient = true;
      } catch (e) {
        if (e.code !== "23505") throw e;
        client = (await db.q("SELECT * FROM clients WHERE lower(email)=lower($1) LIMIT 1", [email])).rows[0] || null;
        if (!client) return res.status(409).json({ error: "Client email already used" });
      }
    }
  } else {
    const email = partner + "@clients.smartsos.local";
    const cr = await db.q("SELECT * FROM clients WHERE lower(email)=$1 OR lower(name)=lower($2) ORDER BY (lower(email)=$1) DESC LIMIT 1", [email, orgName]);
    client = cr.rows[0] || null;
    if (!client) {
      const ins = await db.q("INSERT INTO clients(name,email,created_by,notes) VALUES($1,$2,NULL,$3) RETURNING *", [orgName, email, "Auto-created from partner key"]);
      client = ins.rows[0]; newClient = true;
    }
  }
  if (newClient && client) await autoStarterIfNeeded(client.id, "Starter (auto-assigned on key creation)");
  if (client) {
    const plan = await getClientLimits(client.id);
    const cnt = (await db.q("SELECT count(*)::int AS n FROM partner_keys WHERE client_id=$1 AND deleted_at IS NULL", [client.id])).rows[0].n;
    if (plan && cnt >= plan.limits.maxApiKeys) {
      return res.status(402).json({ error: "api_key_limit_reached", message: `This client's plan (${plan.plan.package.name}) allows ${plan.limits.maxApiKeys} API key(s). Upgrade the package to add more.`, limits: plan.limits });
    }
  }
  const apiKey = genApiKey(partner), readToken = genReadToken(), webhookSecret = genWebhookSecret();
  const r = await db.q(`INSERT INTO partner_keys(key_hash,key_prefix,key_enc,partner,org_name,webhook_url,webhook_secret,read_token,allowed_origins,owner_admin_id,client_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [sha256(apiKey), keyPrefix(apiKey), encrypt(apiKey), partner, orgName, webhookUrl, webhookSecret, readToken, cleanOrigins(req.body?.allowedOrigins),
     isSuper(req.admin) ? null : req.admin.id, client?.id || null]);
  await reloadKeys();
  if (client) await checkUsageWarnings(client.id);
  res.status(201).json({ key: await keyView(r.rows[0], req.admin, await adminNameMap()), apiKey, readToken, webhookSecret, client: client ? clientView(await getClientRow(client.id)) : null });
});
app.get("/api/keys/:id/reveal", requireAdmin, (req, res) => {
  const k = ownKey(req, res); if (!k) return;
  const apiKey = k.key_enc ? decrypt(k.key_enc) : null;
  res.json({ apiKey, webhookSecret: k.webhook_secret, readToken: k.read_token, note: apiKey ? undefined : "Key can't be revealed (SESSION_SECRET changed?) — rotate to get a new one." });
});
app.patch("/api/keys/:id", requireAdmin, async (req, res) => {
  const k = ownKey(req, res); if (!k) return;
  const b = req.body || {};
  const sets = [], vals = [k.id];
  const add = (col, v) => { vals.push(v); sets.push(col + "=$" + vals.length); };
  if (typeof b.enabled === "boolean") add("enabled", b.enabled);
  if (typeof b.orgName === "string" && b.orgName.trim()) add("org_name", b.orgName.trim().slice(0, 80));
  if ("webhookUrl" in b) { try { add("webhook_url", cleanWebhook(b.webhookUrl)); } catch (e) { return res.status(400).json({ error: e.message }); } }
  if ("allowedOrigins" in b) add("allowed_origins", cleanOrigins(b.allowedOrigins));
  if (sets.length) await db.q("UPDATE partner_keys SET " + sets.join(",") + " WHERE id=$1", vals);
  await reloadKeys();
  res.json({ key: await keyView(keysById.get(k.id), req.admin, await adminNameMap()) });
});
app.post("/api/keys/:id/rotate", requireAdmin, async (req, res) => {
  const k = ownKey(req, res); if (!k) return;
  const what = req.body?.what || "api";
  const out = {};
  if (what === "api") {
    const apiKey = genApiKey(k.partner);
    await db.q("UPDATE partner_keys SET key_hash=$2,key_prefix=$3,key_enc=$4,imported=false WHERE id=$1", [k.id, sha256(apiKey), keyPrefix(apiKey), encrypt(apiKey)]);
    out.apiKey = apiKey;
  } else if (what === "read") {
    out.readToken = genReadToken();
    await db.q("UPDATE partner_keys SET read_token=$2 WHERE id=$1", [k.id, out.readToken]);
    closeFeedSubscribers(k.id);
  } else if (what === "webhook") {
    out.webhookSecret = genWebhookSecret();
    await db.q("UPDATE partner_keys SET webhook_secret=$2 WHERE id=$1", [k.id, out.webhookSecret]);
  } else return res.status(400).json({ error: "what must be api|read|webhook" });
  await reloadKeys();
  res.json({ ok: true, ...out });
});
app.delete("/api/keys/:id", requireAdmin, async (req, res) => {
  const k = ownKey(req, res); if (!k) return;
  // Soft-delete: key goes to trash and is disabled so the API stops accepting it. Sessions keep their key link.
  await db.q("UPDATE partner_keys SET deleted_at=now(), enabled_before_delete=enabled, enabled=false WHERE id=$1", [k.id]);
  closeFeedSubscribers(k.id);
  await reloadKeys();
  res.json({ ok: true, trashed: true });
});
// ---- trash (soft-deleted keys + admins) ----
app.get("/api/trash", requireAdmin, async (req, res) => {
  const sup = isSuper(req.admin);
  const names = await adminNameMap();
  const kr = await db.q("SELECT * FROM partner_keys WHERE deleted_at IS NOT NULL" + (sup ? "" : " AND owner_admin_id=$1") + " ORDER BY deleted_at DESC", sup ? [] : [req.admin.id]);
  const items = kr.rows.map((k) => ({ type: "key", id: k.id, name: k.org_name, sub: k.partner + " · " + k.key_prefix + "…", deletedAt: k.deleted_at,
    owner: k.owner_admin_id ? (names.get(k.owner_admin_id) || "deleted admin") : ADMIN_USER, wasEnabled: k.enabled_before_delete !== false }));
  if (sup) {
    const ar = await db.q("SELECT id,username,email,deleted_at,trash_meta FROM admins WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
    for (const a of ar.rows) items.push({ type: "admin", id: a.id, name: a.username, sub: a.email, deletedAt: a.deleted_at,
      movedKeys: a.trash_meta?.keyIds?.length || 0, movedSessions: a.trash_meta?.sessionIds?.length || 0 });
  }
  items.sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt));
  res.json({ items });
});
app.post("/api/trash/:type/:id/restore", requireAdmin, async (req, res) => {
  const { type, id } = req.params;
  if (type === "key") {
    const r = await db.q("SELECT * FROM partner_keys WHERE id=$1 AND deleted_at IS NOT NULL", [id]).catch(() => ({ rows: [] }));
    const k = r.rows[0];
    if (!k || !canSeeKey(req.admin, k)) return res.status(404).json({ error: "not found in trash" });
    const en = k.enabled_before_delete !== false;
    await db.q("UPDATE partner_keys SET deleted_at=NULL, enabled=$2, enabled_before_delete=NULL WHERE id=$1", [id, en]);
    await reloadKeys();
    return res.json({ ok: true, type, id, enabled: en });
  }
  if (type === "admin") {
    if (!isSuper(req.admin)) return res.status(403).json({ error: "superadmin_only" });
    const r = await db.q("SELECT * FROM admins WHERE id=$1 AND deleted_at IS NOT NULL", [id]).catch(() => ({ rows: [] }));
    const a = r.rows[0];
    if (!a) return res.status(404).json({ error: "not found in trash" });
    // Hand back keys/sessions that were moved to the superadmin on delete and still belong to the superadmin.
    const m = a.trash_meta || {};
    const kr = m.keyIds?.length ? await db.q("UPDATE partner_keys SET owner_admin_id=$1 WHERE id = ANY($2::uuid[]) AND owner_admin_id IS NULL", [id, m.keyIds]) : { rowCount: 0 };
    const sr = m.sessionIds?.length ? await db.q("UPDATE sessions SET owner_admin_id=$1 WHERE id = ANY($2::text[]) AND owner_admin_id IS NULL", [id, m.sessionIds]) : { rowCount: 0 };
    for (const s of sessions.values()) if (s.ownerAdminId == null && m.sessionIds?.includes(s.id)) s.ownerAdminId = id;
    await db.q("UPDATE admins SET deleted_at=NULL, trash_meta=NULL WHERE id=$1", [id]);
    await reloadKeys();
    return res.json({ ok: true, type, id, keysReturned: kr.rowCount, sessionsReturned: sr.rowCount });
  }
  res.status(400).json({ error: "type must be key or admin" });
});
app.get("/api/keys/:id/activity", requireAdmin, async (req, res) => {
  const k = ownKey(req, res); if (!k) return;
  const r = await db.q("SELECT ts,method,endpoint,session_id,status,ip,error,detail FROM partner_activity WHERE key_id=$1 ORDER BY ts DESC LIMIT 200", [k.id]);
  res.json({ activity: r.rows });
});
app.get("/api/activity", requireAdmin, async (req, res) => {
  const ids = [...keysById.values()].filter((k) => canSeeKey(req.admin, k)).map((k) => k.id);
  if (!ids.length) return res.json({ activity: [] });
  const r = await db.q(`SELECT a.ts,a.method,a.endpoint,a.session_id,a.status,a.ip,a.error,a.detail,k.org_name FROM partner_activity a JOIN partner_keys k ON k.id=a.key_id
    WHERE a.key_id = ANY($1::uuid[]) ORDER BY a.ts DESC LIMIT 200`, [ids]);
  res.json({ activity: r.rows });
});
app.post("/api/keys/:id/webhook-test", requireAdmin, async (req, res) => {
  const k = ownKey(req, res); if (!k) return;
  if (!k.webhook_url) return res.status(400).json({ error: "No webhook URL set" });
  const r = await sendWebhook(k, k.webhook_url, "ping", { ts: Date.now(), message: "Smart SOS webhook test" });
  res.json(r);
});

// =====================================================================
// billing admin API (packages, clients, subscriptions, usage)
// =====================================================================
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function clientVisible(a, c) { return !!a && !!c && (isSuper(a) || c.created_by === a.id); }
function clientView(c) {
  const hasLogin = !!(c.login_id && !c.login_deleted_at);
  return { id: c.id, name: c.name, email: c.email, phone: c.phone || null, status: c.status, notes: c.notes || null,
    createdBy: c.created_by || null, overageEnabled: !!c.overage_enabled,
    hasLogin, loginUsername: hasLogin ? c.login_username : null, loginEmail: hasLogin ? c.login_email : null,
    createdAt: c.created_at, updatedAt: c.updated_at };
}
const CLIENT_SELECT = `c.*, a.id AS login_id, a.username AS login_username, a.email AS login_email, a.deleted_at AS login_deleted_at`;
function packageView(p) {
  return { id: p.id, name: p.name, slug: p.slug, priceMonthly: Number(p.price_monthly), maxDevices: p.max_devices,
    maxSessions: p.max_sessions, maxStorageGb: Number(p.max_storage_gb), maxApiKeys: p.max_api_keys,
    maxConcurrent: p.max_concurrent, mediaRetentionDays: p.media_retention_days, features: p.features || {},
    overageSessionPrice: Number(p.overage_session_price || 0), overageDevicePrice: Number(p.overage_device_price || 0),
    overageGbPrice: Number(p.overage_gb_price || 0), isActive: p.is_active, createdAt: p.created_at };
}
function subscriptionView(s) {
  const today = dateStr();
  let status = s.status;
  if ((status === "active" || status === "pending") && s.end_date < today) status = "expired";
  else if (status === "active" && s.start_date > today) status = "pending";
  return { id: s.id, packageId: s.package_id, packageName: s.package_name, packageSlug: s.package_slug,
    priceMonthly: s.price_monthly != null ? Number(s.price_monthly) : null, startDate: s.start_date, endDate: s.end_date,
    status, notes: s.notes || null, assignedBy: s.assigned_by || null, createdAt: s.created_at };
}
async function listSubscriptions(clientId) {
  const r = await db.q(`SELECT s.id, s.package_id, s.start_date::text AS start_date, s.end_date::text AS end_date, s.status,
      s.notes, s.assigned_by, s.created_at, p.name AS package_name, p.slug AS package_slug, p.price_monthly
    FROM client_subscriptions s JOIN packages p ON p.id = s.package_id
    WHERE s.client_id=$1 ORDER BY s.start_date DESC, s.created_at DESC`, [clientId]);
  return r.rows.map(subscriptionView);
}
async function getClientRow(id) {
  if (!UUID_RE.test(String(id || ""))) return null;
  const r = await db.q(`SELECT ${CLIENT_SELECT} FROM clients c LEFT JOIN admins a ON a.id = c.created_by WHERE c.id=$1`, [id]);
  return r.rows[0] || null;
}
async function clientUsageReport(c) {
  const plan = await getClientLimits(c.id);
  const usage = await getCurrentMonthUsage(c.id);
  const kr = await db.q("SELECT count(*)::int AS n FROM partner_keys WHERE client_id=$1 AND deleted_at IS NULL", [c.id]);
  const concurrent = clientActiveCount(c.id);
  return {
    client: clientView(c),
    plan: plan ? plan.plan : null,
    limits: plan ? plan.limits : null,
    usage: { ...usage, concurrent },
    period: { start: usage.period_start, end: usage.period_end },
    keyCount: kr.rows[0]?.n || 0,
    frozen: !plan || c.status !== "active",
  };
}
async function assignSubscription({ clientId, packageId, startDate, endDate, notes, assignedBy }) {
  await db.q(`UPDATE client_subscriptions SET status='expired'
    WHERE client_id=$1 AND status IN ('active','pending') AND start_date <= $3::date AND end_date >= $2::date`,
    [clientId, startDate, endDate]);
  const today = dateStr();
  const status = startDate > today ? "pending" : (endDate < today ? "expired" : "active");
  await db.q(`INSERT INTO client_subscriptions(client_id, package_id, start_date, end_date, status, assigned_by, notes)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [clientId, packageId, startDate, endDate, status, assignedBy || null, notes || null]);
  return status;
}
async function autoStarterIfNeeded(clientId, notes) {
  const has = await db.q("SELECT 1 FROM client_subscriptions WHERE client_id=$1 LIMIT 1", [clientId]);
  if (has.rowCount) return;
  const pk = await db.q("SELECT id FROM packages WHERE slug='starter'");
  if (!pk.rows[0]) return;
  const today = dateStr();
  await db.q(`INSERT INTO client_subscriptions(client_id, package_id, start_date, end_date, status, notes)
    VALUES($1,$2,$3,$4,'active',$5)`, [clientId, pk.rows[0].id, today, addDaysStr(today, 7), notes || "Starter (auto-assigned, 7-day trial)"]);
}

app.get("/api/admin/packages", requireAdmin, async (req, res) => {
  const r = await db.q("SELECT * FROM packages ORDER BY price_monthly, name");
  res.json({ packages: r.rows.map(packageView) });
});
app.get("/api/admin/clients", requireAdmin, async (req, res) => {
  const sup = isSuper(req.admin);
  const clientRole = req.admin.role === "client";
  const rows = (await db.q(`SELECT ${CLIENT_SELECT} FROM clients c LEFT JOIN admins a ON a.id = c.created_by
    ${sup ? "" : clientRole ? "WHERE c.created_by=$1" : "WHERE c.created_by=$1 OR c.id IN (SELECT k.client_id FROM partner_keys k WHERE k.owner_admin_id=$1 AND k.client_id IS NOT NULL)"}
    ORDER BY c.created_at DESC`, sup ? [] : [req.admin.id])).rows;
  const clients = [];
  for (const c of rows) {
    const rep = await clientUsageReport(c);
    let subscription;
    if (rep.plan) {
      subscription = { id: rep.plan.subscriptionId, packageName: rep.plan.package.name, packageSlug: rep.plan.package.slug,
        priceMonthly: rep.plan.package.priceMonthly, startDate: rep.plan.startDate, endDate: rep.plan.endDate, status: rep.plan.status };
    } else {
      subscription = (await listSubscriptions(c.id))[0] || null;
    }
    clients.push({ ...rep.client, keyCount: rep.keyCount, activePlan: !!rep.plan, subscription, usage: rep.usage, limits: rep.limits });
  }
  res.json({ clients });
});
const LOGIN_USER_RE = /^[a-zA-Z0-9._-]{3,40}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
async function linkClientKeys(adminId, clientId) {
  await db.q("UPDATE partner_keys SET owner_admin_id=$1 WHERE client_id=$2 AND owner_admin_id IS NULL", [adminId, clientId]);
  await db.q(`UPDATE sessions SET owner_admin_id=$1 WHERE owner_admin_id IS NULL AND key_id IN (SELECT id FROM partner_keys WHERE client_id=$2)`, [adminId, clientId]);
  for (const s of sessions.values()) {
    if (s.ownerAdminId == null && s.keyId && keysById.get(s.keyId)?.client_id === clientId) s.ownerAdminId = adminId;
  }
  await reloadKeys();
}
app.post("/api/admin/clients", requireAdmin, requireSuper, async (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 120);
  const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
  const phone = req.body?.phone ? String(req.body.phone).trim().slice(0, 60) : null;
  const notes = req.body?.notes ? String(req.body.notes).trim().slice(0, 1000) : null;
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!name) return res.status(400).json({ error: "Client name required" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Valid email required" });
  if (!isSuper(req.admin)) {
    try {
      const r = await db.q("INSERT INTO clients(name,email,phone,notes,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id",
        [name, email, phone, notes, req.admin.id]);
      return res.status(201).json({ client: clientView(await getClientRow(r.rows[0].id)) });
    } catch (e) {
      if (e.code === "23505") return res.status(409).json({ error: "Email already used by another client" });
      throw e;
    }
  }
  // Superadmin: optional login details. The client email is the login email.
  if (username || password) {
    if (!LOGIN_USER_RE.test(username)) return res.status(400).json({ error: "Username: 3–40 letters, digits, . _ -" });
    if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
    if (username.toLowerCase() === ADMIN_USER.toLowerCase()) return res.status(409).json({ error: "Username taken" });
  }
  const conn = await db.pool.connect();
  try {
    await conn.query("BEGIN");
    const t = await conn.query("SELECT 1 FROM clients WHERE lower(email)=lower($1)", [email]);
    if (t.rowCount) { await conn.query("ROLLBACK"); return res.status(409).json({ error: "Email already used by another client" }); }
    let admin = (await conn.query("SELECT * FROM admins WHERE lower(email)=lower($1) FOR UPDATE", [email])).rows[0] || null;
    if (admin?.deleted_at) { await conn.query("ROLLBACK"); return res.status(409).json({ error: "This email belongs to a deleted admin. Restore it from Trash first." }); }
    let loginCreated = false;
    if (!admin && username && password) {
      try {
        admin = (await conn.query("INSERT INTO admins(username,email,pass_hash,created_by,role) VALUES($1,$2,$3,NULL,'client') RETURNING *",
          [username, email, hashPassword(password)])).rows[0];
        loginCreated = true;
      } catch (e) {
        await conn.query("ROLLBACK");
        if (e.code === "23505") return res.status(409).json({ error: /email/.test((e.detail || "") + (e.constraint || "")) ? "Email already used by another admin login" : "Username taken" });
        throw e;
      }
    }
    if (admin && !loginCreated) await conn.query("UPDATE admins SET role='client' WHERE id=$1", [admin.id]);
    const ins = await conn.query("INSERT INTO clients(name,email,phone,notes,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id",
      [name, email, phone, notes, admin ? admin.id : null]);
    await conn.query("COMMIT");
    if (admin) await linkClientKeys(admin.id, ins.rows[0].id);
    res.status(201).json({ client: clientView(await getClientRow(ins.rows[0].id)), loginCreated, loginLinked: !!(admin && !loginCreated) });
  } catch (e) {
    await conn.query("ROLLBACK").catch(() => {});
    if (e.code === "23505") return res.status(409).json({ error: "Email already used" });
    throw e;
  } finally { conn.release(); }
});
app.get("/api/admin/clients/:id", requireAdmin, async (req, res) => {
  const c = await getClientRow(req.params.id);
  if (!c || !clientVisible(req.admin, c)) return res.status(404).json({ error: "not found" });
  const rep = await clientUsageReport(c);
  const subscriptions = await listSubscriptions(c.id);
  const names = await adminNameMap();
  const kr = await db.q("SELECT * FROM partner_keys WHERE client_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC", [c.id]);
  const nr = await db.q("SELECT metric, threshold, channel, status, detail, created_at FROM billing_notifications WHERE client_id=$1 ORDER BY created_at DESC LIMIT 20", [c.id]);
  res.json({ ...rep, subscriptions, keys: await Promise.all(kr.rows.map((k) => keyView(k, req.admin, names))),
    notifications: nr.rows.map((n) => ({ metric: n.metric, threshold: n.threshold, channel: n.channel, status: n.status, detail: n.detail, createdAt: n.created_at })) });
});
app.patch("/api/admin/clients/:id", requireAdmin, requireSuper, async (req, res) => {
  const c = await getClientRow(req.params.id);
  if (!c || !clientVisible(req.admin, c)) return res.status(404).json({ error: "not found" });
  const b = req.body || {};
  const sets = [], vals = [c.id];
  const add = (col, v) => { vals.push(v); sets.push(col + "=$" + vals.length); };
  if (typeof b.name === "string" && b.name.trim()) add("name", b.name.trim().slice(0, 120));
  let newEmail = null;
  if (typeof b.email === "string") {
    const email = b.email.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Valid email required" });
    newEmail = email;
    if (email !== String(c.email).toLowerCase()) {
      const dup = await db.q("SELECT 1 FROM clients WHERE lower(email)=lower($1) AND id<>$2", [email, c.id]);
      if (dup.rowCount) return res.status(409).json({ error: "Email already used by another client" });
      add("email", email);
    }
  }
  if ("phone" in b) add("phone", b.phone ? String(b.phone).trim().slice(0, 60) : null);
  if ("notes" in b) add("notes", b.notes ? String(b.notes).trim().slice(0, 1000) : null);
  if (typeof b.status === "string") {
    if (!["active", "suspended", "deleted"].includes(b.status)) return res.status(400).json({ error: "status must be active, suspended or deleted" });
    add("status", b.status);
  }
  if (typeof b.overage_enabled === "boolean") add("overage_enabled", b.overage_enabled);
  if (!sets.length) return res.json({ client: clientView(c) });
  try {
    // Keep the linked admin login email in sync when the client email changes.
    if (newEmail && c.login_id && c.login_email && String(c.login_email).toLowerCase() === String(c.email).toLowerCase() && newEmail !== String(c.email).toLowerCase()) {
      try { await db.q("UPDATE admins SET email=$2 WHERE id=$1", [c.login_id, newEmail]); }
      catch (e) { if (e.code === "23505") return res.status(409).json({ error: "Email already used by another admin login" }); throw e; }
    }
    await db.q("UPDATE clients SET " + sets.join(", ") + ", updated_at=now() WHERE id=$1", vals);
    res.json({ client: clientView(await getClientRow(c.id)) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Email already used by another client" });
    throw e;
  }
});
// Create or update the client login (admins row). Superadmin only.
app.post("/api/admin/clients/:id/login", requireAdmin, requireSuper, async (req, res) => {
  const c = await getClientRow(req.params.id);
  if (!c) return res.status(404).json({ error: "not found" });
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  const hasLogin = !!(c.login_id && !c.login_deleted_at);
  if (username && !LOGIN_USER_RE.test(username)) return res.status(400).json({ error: "Username: 3–40 letters, digits, . _ -" });
  if (username && username.toLowerCase() === ADMIN_USER.toLowerCase()) return res.status(409).json({ error: "Username taken" });
  if (password && password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  let adminId = hasLogin ? c.login_id : null;
  let created = false;
  try {
    if (!adminId) {
      if (!username) return res.status(400).json({ error: "Username required" });
      if (!password) return res.status(400).json({ error: "Password required (min 8 characters)" });
      const existing = (await db.q("SELECT * FROM admins WHERE lower(email)=lower($1)", [c.email])).rows[0];
      if (existing?.deleted_at) return res.status(409).json({ error: "This email belongs to a deleted admin. Restore it from Trash first." });
      if (existing) {
        adminId = existing.id;
        await db.q("UPDATE admins SET role='client' WHERE id=$1", [adminId]);
      } else {
        const r = await db.q("INSERT INTO admins(username,email,pass_hash,created_by,role) VALUES($1,$2,$3,NULL,'client') RETURNING id",
          [username, c.email, hashPassword(password)]);
        adminId = r.rows[0].id; created = true;
      }
    }
    if (!created && (username || password)) {
      const sets = [], vals = [adminId];
      if (username) { vals.push(username); sets.push("username=$" + vals.length); }
      if (password) { vals.push(hashPassword(password)); sets.push("pass_hash=$" + vals.length); sets.push("pw_version=pw_version+1"); }
      if (sets.length) await db.q("UPDATE admins SET " + sets.join(", ") + " WHERE id=$1", vals);
    }
    if (!hasLogin) {
      await db.q("UPDATE clients SET created_by=$2, updated_at=now() WHERE id=$1", [c.id, adminId]);
      await linkClientKeys(adminId, c.id);
    }
    res.json({ client: clientView(await getClientRow(c.id)) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: /email/.test((e.detail || "") + (e.constraint || "")) ? "Email already used by another admin login" : "Username taken" });
    throw e;
  }
});
// Self-service signup: client account + linked client login (Starter trial, 7 days).
app.post("/api/signup", async (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 120);
  const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 160);
  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!name) return res.status(400).json({ error: "Organisation name required" });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "Valid email required" });
  if (!LOGIN_USER_RE.test(username)) return res.status(400).json({ error: "Username: 3–40 letters, digits, . _ -" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  if (username.toLowerCase() === ADMIN_USER.toLowerCase()) return res.status(409).json({ error: "Username taken" });
  const conn = await db.pool.connect();
  try {
    await conn.query("BEGIN");
    const dupA = (await conn.query("SELECT 1 FROM admins WHERE lower(username)=lower($1) OR lower(email)=lower($2)", [username, email])).rowCount;
    if (dupA) { await conn.query("ROLLBACK"); return res.status(409).json({ error: "Username or email already has a login. Sign in instead." }); }
    const dupC = (await conn.query("SELECT 1 FROM clients WHERE lower(email)=lower($1)", [email])).rowCount;
    if (dupC) { await conn.query("ROLLBACK"); return res.status(409).json({ error: "Email already has a client account. Sign in instead." }); }
    const a = (await conn.query("INSERT INTO admins(username,email,pass_hash,role) VALUES($1,$2,$3,'client') RETURNING *",
      [username, email, hashPassword(password)])).rows[0];
    const cl = (await conn.query("INSERT INTO clients(name,email,created_by,notes) VALUES($1,$2,$3,$4) RETURNING *",
      [name, email, a.id, "Self signup"])).rows[0];
    const pk = (await conn.query("SELECT id FROM packages WHERE slug='starter' AND is_active=true")).rows[0];
    if (pk) {
      await conn.query(`INSERT INTO client_subscriptions(client_id, package_id, start_date, end_date, status, notes)
        VALUES($1,$2,CURRENT_DATE,(CURRENT_DATE + INTERVAL '7 days')::date,'active',$3)`,
        [cl.id, pk.id, "Starter trial (7 days, self signup)"]);
    }
    await conn.query("COMMIT");
    res.cookie("sg_session", signCookie({ u: a.id, v: a.pw_version }), COOKIE_OPTS);
    res.status(201).json({ ok: true, role: "client" });
  } catch (e) {
    await conn.query("ROLLBACK").catch(() => {});
    if (e.code === "23505") return res.status(409).json({ error: /email/.test((e.detail || "") + (e.constraint || "")) ? "Email already used" : "Username taken" });
    throw e;
  } finally { conn.release(); }
});
app.post("/api/admin/clients/:id/subscribe", requireAdmin, requireSuper, async (req, res) => {
  const c = await getClientRow(req.params.id);
  if (!c || !clientVisible(req.admin, c)) return res.status(404).json({ error: "not found" });
  const packageId = String(req.body?.package_id || "");
  const startDate = String(req.body?.start_date || "");
  const endDate = String(req.body?.end_date || "");
  const notes = req.body?.notes ? String(req.body.notes).trim().slice(0, 1000) : null;
  if (!UUID_RE.test(packageId)) return res.status(400).json({ error: "package_id required" });
  if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) return res.status(400).json({ error: "start_date and end_date must be YYYY-MM-DD" });
  if (endDate < startDate) return res.status(400).json({ error: "end_date must be on or after start_date" });
  const pk = await db.q("SELECT id FROM packages WHERE id=$1", [packageId]);
  if (!pk.rows[0]) return res.status(400).json({ error: "Unknown package" });
  const status = await assignSubscription({ clientId: c.id, packageId, startDate, endDate, notes, assignedBy: isSuper(req.admin) ? null : req.admin.id });
  res.status(201).json({ ok: true, status, subscriptions: await listSubscriptions(c.id) });
});
app.get("/api/admin/clients/:id/usage", requireAdmin, async (req, res) => {
  const c = await getClientRow(req.params.id);
  if (!c || !clientVisible(req.admin, c)) return res.status(404).json({ error: "not found" });
  res.json(await clientUsageReport(c));
});
app.get("/api/admin/clients/:id/keys", requireAdmin, async (req, res) => {
  const c = await getClientRow(req.params.id);
  if (!c || !clientVisible(req.admin, c)) return res.status(404).json({ error: "not found" });
  const names = await adminNameMap();
  const kr = await db.q("SELECT * FROM partner_keys WHERE client_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC", [c.id]);
  res.json({ keys: await Promise.all(kr.rows.map((k) => keyView(k, req.admin, names))) });
});
// Maintenance: media retention cleanup (nightly job status + manual run).
app.get("/api/admin/maintenance/media-cleanup", requireAdmin, requireSuper, async (req, res) => {
  const last = await db.getMeta("media_cleanup_last_result");
  let parsed = null; try { parsed = last ? JSON.parse(last) : null; } catch {}
  res.json({ last: parsed, cleanupHour: CLEANUP_HOUR, smtpConfigured: smtpConfigured(), smtpIssue: smtpHint() || null });
});
app.post("/api/admin/maintenance/media-cleanup", requireAdmin, requireSuper, async (req, res) => {
  res.json({ result: await runMediaCleanup("manual") });
});
// Client's own read-only plan + usage view.
async function clientIdForAdmin(a) {
  const r = await db.q("SELECT id FROM clients WHERE created_by=$1 ORDER BY created_at LIMIT 1", [a.id]);
  if (r.rows[0]) return r.rows[0].id;
  const r2 = await db.q("SELECT client_id FROM partner_keys WHERE owner_admin_id=$1 AND client_id IS NOT NULL LIMIT 1", [a.id]);
  return r2.rows[0]?.client_id || null;
}
app.get("/api/client/me/usage", requireAdmin, async (req, res) => {
  let cid = null;
  if (isSuper(req.admin)) {
    if (req.query.client_id && UUID_RE.test(String(req.query.client_id))) cid = String(req.query.client_id);
    else return res.status(404).json({ error: "no_client_linked", message: "Pick a client on the Clients page to view usage." });
  } else {
    cid = await clientIdForAdmin(req.admin);
  }
  if (!cid) return res.status(404).json({ error: "no_client_linked", message: "No client account is linked to this login." });
  const c = await getClientRow(cid);
  if (!c || !clientVisible(req.admin, c)) return res.status(404).json({ error: "not found" });
  res.json(await clientUsageReport(c));
});

// Client package change requests (upgrade or downgrade). Clients request; superadmin approves or rejects.
const PKG_REQ_SELECT = `SELECT r.id, r.client_id, r.request_type, r.note, r.status, r.review_note, r.created_at, r.reviewed_at,
    p.id AS package_id, p.name AS package_name, p.slug AS package_slug, p.price_monthly,
    cp.name AS current_package_name, c.name AS client_name, c.email AS client_email
  FROM package_requests r JOIN packages p ON p.id=r.requested_package_id
  LEFT JOIN packages cp ON cp.id=r.current_package_id JOIN clients c ON c.id=r.client_id`;
const requestView = (r) => ({ id: r.id, clientId: r.client_id, clientName: r.client_name, clientEmail: r.client_email,
  requestType: r.request_type, note: r.note || null, status: r.status, reviewNote: r.review_note || null,
  packageId: r.package_id, packageName: r.package_name, packageSlug: r.package_slug, priceMonthly: Number(r.price_monthly),
  currentPackageName: r.current_package_name || null, createdAt: r.created_at, reviewedAt: r.reviewed_at || null });
async function listClientRequests(clientId) {
  const r = await db.q(PKG_REQ_SELECT + " WHERE r.client_id=$1 ORDER BY r.created_at DESC LIMIT 50", [clientId]);
  return r.rows.map(requestView);
}
app.get("/api/client/me/package-requests", requireAdmin, async (req, res) => {
  const cid = isSuper(req.admin) ? (UUID_RE.test(String(req.query.client_id || "")) ? String(req.query.client_id) : null) : await clientIdForAdmin(req.admin);
  if (!cid) return res.json({ requests: [] });
  res.json({ requests: await listClientRequests(cid) });
});
app.post("/api/client/me/package-requests", requireAdmin, async (req, res) => {
  if (req.admin.role !== "client") return res.status(403).json({ error: "client_only", message: "Only client logins can request a package change." });
  const cid = await clientIdForAdmin(req.admin);
  if (!cid) return res.status(404).json({ error: "no_client_linked", message: "No client account is linked to this login." });
  const packageId = String(req.body?.package_id || "");
  if (!UUID_RE.test(packageId)) return res.status(400).json({ error: "package_id required" });
  const pk = (await db.q("SELECT * FROM packages WHERE id=$1 AND is_active=true", [packageId])).rows[0];
  if (!pk) return res.status(400).json({ error: "Unknown package" });
  const cur = await getClientLimits(cid);
  const curPk = cur ? cur.plan.package : null;
  if (curPk && curPk.id === pk.id) return res.status(400).json({ error: "same_package", message: "You are already on this package." });
  const requestType = curPk && Number(pk.price_monthly) < Number(curPk.priceMonthly) ? "downgrade" : "upgrade";
  const pending = await db.q("SELECT id FROM package_requests WHERE client_id=$1 AND status='pending' LIMIT 1", [cid]);
  if (pending.rowCount) return res.status(409).json({ error: "request_pending", message: "You already have a pending package request. Wait for the superadmin to review it." });
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
  await db.q(`INSERT INTO package_requests(client_id, requested_by, current_package_id, requested_package_id, request_type, note)
    VALUES($1,$2,$3,$4,$5,$6)`, [cid, req.admin.id, curPk ? curPk.id : null, pk.id, requestType, note]);
  res.status(201).json({ ok: true, requestType, requests: await listClientRequests(cid) });
});
app.get("/api/admin/package-requests", requireAdmin, requireSuper, async (req, res) => {
  const r = await db.q(PKG_REQ_SELECT + " ORDER BY (r.status='pending') DESC, r.created_at DESC LIMIT 100");
  res.json({ requests: r.rows.map(requestView) });
});
app.post("/api/admin/package-requests/:id/approve", requireAdmin, requireSuper, async (req, res) => {
  const id = req.params.id;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "not found" });
  const r = (await db.q("SELECT * FROM package_requests WHERE id=$1", [id])).rows[0];
  if (!r) return res.status(404).json({ error: "not found" });
  if (r.status !== "pending") return res.status(409).json({ error: "request_closed", message: "This request is already " + r.status + "." });
  const today = dateStr();
  await assignSubscription({ clientId: r.client_id, packageId: r.requested_package_id, startDate: today, endDate: addDaysStr(today, 30),
    notes: `Approved package ${r.request_type} request`, assignedBy: null });
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
  await db.q("UPDATE package_requests SET status='approved', reviewed_at=now(), review_note=$2 WHERE id=$1", [id, note]);
  res.json({ ok: true });
});
app.post("/api/admin/package-requests/:id/reject", requireAdmin, requireSuper, async (req, res) => {
  const id = req.params.id;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "not found" });
  const r = (await db.q("SELECT * FROM package_requests WHERE id=$1", [id])).rows[0];
  if (!r) return res.status(404).json({ error: "not found" });
  if (r.status !== "pending") return res.status(409).json({ error: "request_closed", message: "This request is already " + r.status + "." });
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
  await db.q("UPDATE package_requests SET status='rejected', reviewed_at=now(), review_note=$2 WHERE id=$1", [id, note]);
  res.json({ ok: true });
});

// =====================================================================
// sessions: native PWA / Android device endpoints
// =====================================================================
app.post("/api/sos", async (req, res) => {
  const { deviceId, decoyName, lat, lng, acc, source } = req.body || {};
  const id = crypto.randomUUID().slice(0, 8);
  const s = {
    id, deviceId: deviceId || "unknown-device", decoyName: decoyName || "App",
    source: typeof source === "string" && source ? source : "unknown",
    room: newRoomName(id), createdAt: Date.now(), endedAt: null, active: true, status: "SOS triggered",
    locations: [], nearby: [], events: [], audioFiles: [], videoFiles: [], keyId: null, ownerAdminId: null,
  };
  if (typeof lat === "number" && typeof lng === "number") s.locations.push({ lat, lng, acc: acc ?? null, ts: Date.now() });
  sessions.set(id, s);
  await persist(s);
  if (s.locations.length) bg(db.addLocations(id, s.locations));
  await lkCreateRoom(s.room);
  const lk = await mintFor(s, "device-" + s.deviceId, { canPublish: true, canSubscribe: false });
  broadcast({ type: "alert", session: publicSession(s) });
  res.json({ sessionId: id, room: s.room, livekitUrl: LIVEKIT_URL, token: lk.token, expiresAt: lk.expiresAt, ttlSeconds: lk.ttlSeconds });
});

// ---- org-scoped test PWA (/pwa?org=<partner-slug>) — no API key in browser ----
function keyForOrg(slug) {
  const org = String(slug || "").toLowerCase().trim();
  if (!org) return null;
  for (const k of keysById.values()) if (k.partner === org && k.enabled !== false && !k.deleted_at) return k;
  return null;
}
app.get("/api/pwa/org/:slug", (req, res) => {
  const k = keyForOrg(req.params.slug);
  if (!k) return res.status(404).json({ ok: false, error: "unknown_org", message: "No enabled organisation with slug '" + req.params.slug + "'" });
  res.json({ ok: true, orgName: k.org_name, partner: k.partner });
});
app.post("/api/pwa/sos", async (req, res) => {
  const { org, deviceId, decoyName, lat, lng, acc } = req.body || {};
  const k = keyForOrg(org);
  if (!k) return res.status(404).json({ error: "unknown_org", message: "No enabled organisation with slug '" + (org || "") + "'" });
  const ev = await evaluateBilling(k, "sos", { deviceId: String(deviceId || "unknown-device").slice(0, 128) });
  if (ev.deny) { logBillingDeny(k, "/api/pwa/sos", ev.deny); return res.status(ev.deny.status).json(ev.deny.body); }
  const id = crypto.randomUUID().slice(0, 8);
  const s = {
    id, deviceId: String(deviceId || "unknown-device").slice(0, 128), decoyName: String(decoyName || k.org_name || "App").slice(0, 80),
    source: "pwa", partner: k.partner, keyId: k.id, ownerAdminId: k.owner_admin_id || null, externalRef: null, user: null, metadata: { test_pwa: true },
    callbackUrl: null, room: newRoomName(id), createdAt: Date.now(), endedAt: null, active: true,
    status: "SOS triggered (pwa test · " + k.partner + ")", locations: [], nearby: [], audioFiles: [], videoFiles: [], events: [],
  };
  if (typeof lat === "number" && typeof lng === "number") s.locations.push({ lat, lng, acc: acc ?? null, ts: Date.now() });
  sessions.set(id, s);
  await persist(s);
  await recordSessionCreated(k, s, ev.overage);
  if (s.locations.length) bg(db.addLocations(id, s.locations));
  await lkCreateRoom(s.room);
  const lk = await mintFor(s, "device-" + s.deviceId, { canPublish: true, canSubscribe: false });
  broadcast({ type: "alert", session: publicSession(s) });
  try { notifyPartner(s, "session.created"); } catch {}
  res.json({ sessionId: id, room: s.room, livekitUrl: LIVEKIT_URL, token: lk.token, expiresAt: lk.expiresAt, ttlSeconds: lk.ttlSeconds, org: k.partner, orgName: k.org_name });
});

function addLocationPoints(s, pts) {
  for (const p of pts) s.locations.push(p);
  while (s.locations.length > MAX_LOCATIONS) s.locations.shift();
  bg(db.addLocations(s.id, pts));
  persist(s);
  broadcast({ type: "location", sessionId: s.id, point: s.locations.at(-1) });
}
function setNearby(s, list) {
  s.nearby = list;
  bg(db.addNearby(s.id, list));
  persist(s);
  broadcast({ type: "nearby", sessionId: s.id, devices: list });
}

app.post("/api/session/:id/location", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "no session" });
  const { lat, lng, acc } = req.body || {};
  if (typeof lat !== "number" || typeof lng !== "number") return res.status(400).json({ error: "lat/lng required" });
  addLocationPoints(s, [{ lat, lng, acc: acc ?? null, ts: Date.now() }]);
  res.json({ ok: true });
});
app.post("/api/session/:id/nearby", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "no session" });
  const list = Array.isArray(req.body?.devices) ? req.body.devices.slice(0, MAX_NEARBY) : [];
  setNearby(s, list);
  res.json({ ok: true, count: list.length });
});
app.post("/api/session/:id/stop", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "no session" });
  if (s.active) {
    endSessionObj(s, "ended by device");
    broadcast({ type: "ended", sessionId: s.id, by: "device", session: publicSession(s) });
  }
  res.json({ ok: true, active: s.active, status: s.status });
});
app.get("/api/session/:id/status", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "no session" });
  res.json({ id: s.id, active: !!s.active, status: s.status, endedAt: s.endedAt || null });
});

// =====================================================================
// media (audio + video, separate streams; files on disk, metadata in DB)
// =====================================================================
const MB = 1024 * 1024;
const AUDIO_MAX_BYTES = 25 * MB, VIDEO_MAX_BYTES = 40 * MB;
// Accept any file field name (audio, video, file, ...) and enforce the per-kind size limit.
const uploadAudio = multer({ storage: multer.memoryStorage(), limits: { fileSize: AUDIO_MAX_BYTES } });
const uploadVideo = multer({ storage: multer.memoryStorage(), limits: { fileSize: VIDEO_MAX_BYTES } });
const sessionAudioDir = (id) => path.join(AUDIO_DIR, id);
const sessionVideoDir = (id) => path.join(VIDEO_DIR, id);
// Raw body parser for non-multipart requests: any content type is read and the real container is detected from the bytes.
const rawBody = (limit) => express.raw({ type: (req) => !/^multipart\/form-data/i.test(req.headers["content-type"] || ""), limit });
const rawAudio = rawBody(AUDIO_MAX_BYTES), rawVideo = rawBody(VIDEO_MAX_BYTES);
function videoCamSafe(cam) { return String(cam || "cam").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "cam"; }
function bufFromReq(req) {
  const f = req.file || (Array.isArray(req.files) ? req.files[0] : null);
  if (f && f.buffer) return { buf: f.buffer, mime: f.mimetype };
  if (Buffer.isBuffer(req.body) && req.body.length) return { buf: req.body, mime: req.headers["content-type"] };
  return { buf: null, mime: null };
}
function mediaUploadOpts(req) {
  const form = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
  const seqRaw = String(req.query.seq ?? req.query.index ?? req.headers["x-chunk-index"] ?? form.seq ?? form.index ?? "").trim();
  const seq = /^\d{1,9}$/.test(seqRaw) ? parseInt(seqRaw, 10) : null;
  const idemRaw = String(req.headers["idempotency-key"] || req.query.idempotency_key || form.idempotency_key || "").trim();
  const idempotencyKey = idemRaw ? idemRaw.slice(0, 120) : null;
  const cam = videoCamSafe(req.query.cam || req.headers["x-sos-cam"] || form.cam || "cam");
  return { seq, idempotencyKey, cam };
}
// ---- chunk validation: only complete, playable WebM (EBML) or MP4 clips are stored ----
function detectContainer(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "webm";
  if (buf.toString("latin1", 4, 8) === "ftyp") return "mp4";
  return null;
}
const FFPROBE = process.env.FFPROBE_PATH || (process.env.FFMPEG_PATH ? path.join(path.dirname(process.env.FFMPEG_PATH), process.platform === "win32" ? "ffprobe.exe" : "ffprobe") : "ffprobe");
const MEDIA_PROBE = !/^(0|false|off)$/i.test(String(process.env.MEDIA_PROBE ?? "1"));
function runFfprobe(fp) {
  return new Promise((resolve) => {
    let out = "", err = "", p;
    try { p = spawn(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", fp]); }
    catch { return resolve({ unavailable: true }); }
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("error", () => resolve({ unavailable: true }));
    p.on("close", (code) => {
      if (code !== 0) return resolve({ ok: false, error: err.trim().split("\n").slice(-1)[0] || "ffprobe exit " + code });
      try {
        const j = JSON.parse(out || "{}");
        const streams = (j.streams || []).map((x) => x.codec_type).filter(Boolean);
        const dur = Number(j.format && j.format.duration);
        resolve({ ok: true, streams, duration: Number.isFinite(dur) && dur > 0 ? dur : null });
      } catch { resolve({ ok: false, error: "ffprobe output unreadable" }); }
    });
  });
}
function mediaErr(status, code, message) { const e = new Error(message || code); e.status = status; e.code = code; return e; }
async function validateClip(fp, kind, container) {
  if (!container) throw mediaErr(415, "unsupported_media", "Clip is not a WebM or MP4 file. Send one complete, playable clip per request (restart MediaRecorder about every 60 s; do not send timeslice fragments).");
  if (!MEDIA_PROBE) return null;
  const pr = await runFfprobe(fp);
  if (pr.unavailable) return null; // ffprobe not installed: accept on the file signature
  if (!pr.ok) throw mediaErr(415, "invalid_media", "Clip could not be read as a media file (" + pr.error + "). Send a complete, playable WebM/MP4 clip.");
  if (kind === "audio" && !pr.streams.includes("audio")) throw mediaErr(415, "invalid_media", "Clip has no audio stream.");
  if (kind === "video" && !pr.streams.includes("video")) throw mediaErr(415, "invalid_media", "Clip has no video stream.");
  return pr;
}
// One upload at a time per session+kind+cam, so two chunks never get the same number or overwrite each other.
const mediaLocks = new Map();
function withMediaLock(key, fn) {
  const prev = mediaLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  mediaLocks.set(key, tail);
  tail.finally(() => { if (mediaLocks.get(key) === tail) mediaLocks.delete(key); });
  return run;
}
// Idempotency: a retried upload with the same Idempotency-Key returns the first saved chunk instead of a duplicate.
const idemCache = new Map();
function cacheIdem(key, value) {
  idemCache.set(key, value);
  while (idemCache.size > 5000) idemCache.delete(idemCache.keys().next().value);
}
async function saveMedia(s, kind, buf, mime, cam, opts = {}) {
  const dir = kind === "audio" ? sessionAudioDir(s.id) : sessionVideoDir(s.id);
  const container = detectContainer(buf);
  if (!container) throw mediaErr(415, "unsupported_media", "Clip is not a WebM or MP4 file. Send one complete, playable clip per request (restart MediaRecorder about every 60 s; do not send timeslice fragments).");
  const camSafe = kind === "video" ? videoCamSafe(cam) : "cam";
  const prefix = kind === "audio" ? "chunk-" : "video-" + camSafe + "-";
  const lockKey = s.id + ":" + kind + (kind === "video" ? ":" + camSafe : "");
  const idemKey = opts.idempotencyKey ? s.id + ":" + opts.idempotencyKey : null;
  if (idemKey && idemCache.has(idemKey)) return { ...idemCache.get(idemKey), idempotent: true };
  return withMediaLock(lockKey, async () => {
    if (idemKey && idemCache.has(idemKey)) return { ...idemCache.get(idemKey), idempotent: true };
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    const ext = kind === "audio" ? (container === "mp4" ? "m4a" : "webm") : (container === "mp4" ? "mp4" : "webm");
    const storedMime = (kind === "audio" ? "audio/" : "video/") + (ext === "m4a" || ext === "mp4" ? "mp4" : "webm");
    const seqOf = (f) => parseInt((f.match(/-(\d+)\.\w+$/) || [])[1] || "0", 10);
    const readChunks = async () => (await fsp.readdir(dir).catch(() => [])).filter((f) => f.startsWith(prefix) && /-\d+\.(webm|mp4|m4a)$/i.test(f));
    const wanted = Number.isInteger(opts.seq) && opts.seq >= 0 ? opts.seq : null;
    let name, seq, created = false;
    if (wanted !== null) {
      seq = wanted;
      const existing = (await readChunks()).find((f) => seqOf(f) === seq);
      if (existing) {
        const st = await fsp.stat(path.join(dir, existing)).catch(() => null);
        if (st && st.size === buf.length) { // retry of the same clip
          const out = { kind, name: existing, seq, bytes: st.size, mime: storedMime, idempotent: true };
          if (idemKey) cacheIdem(idemKey, out);
          return out;
        }
        throw mediaErr(409, "chunk_conflict", "A different clip already exists at seq " + seq + ". Use a new seq, or resend the same clip bytes with the same Idempotency-Key.");
      }
      name = prefix + String(seq).padStart(4, "0") + "." + ext;
      await fsp.writeFile(path.join(dir, name), buf, { flag: "wx" });
      created = true;
    } else {
      for (let attempt = 0; attempt < 1000 && !created; attempt++) {
        const names = await readChunks();
        seq = names.reduce((m, f) => Math.max(m, seqOf(f)), -1) + 1;
        name = prefix + String(seq).padStart(4, "0") + "." + ext;
        try { await fsp.writeFile(path.join(dir, name), buf, { flag: "wx" }); created = true; }
        catch (e) { if (e.code !== "EEXIST") throw e; }
      }
      if (!created) throw mediaErr(500, "write_failed", "Could not allocate a chunk number.");
    }
    const fp = path.join(dir, name);
    let probe = null;
    if (created) {
      try { probe = await validateClip(fp, kind, container); }
      catch (e) { await fsp.unlink(fp).catch(() => {}); throw e; }
    }
    const list = kind === "audio" ? s.audioFiles : s.videoFiles;
    if (!list.includes(name)) list.push(name);
    bg(db.addMedia({ sessionId: s.id, kind, cam: kind === "video" ? camSafe : null, relPath: kind + "/" + s.id + "/" + name, name, bytes: buf.length, mime: storedMime, seq, ...(probe?.duration ? { durationMs: Math.round(probe.duration * 1000) } : {}) }));
    broadcast(kind === "audio"
      ? { type: "audio", sessionId: s.id, file: name, count: s.audioFiles.length }
      : { type: "video", sessionId: s.id, file: name, cam: camSafe, count: s.videoFiles.length });
    const mk = s.keyId && keysById.get(s.keyId);
    if (mk) await recordStorageUsage(mk, buf.length);
    const out = { kind, name, seq, bytes: buf.length, mime: storedMime };
    if (idemKey) cacheIdem(idemKey, out);
    return out;
  });
}

// Post-end media window: final partial + delayed (offline) clips may still upload to the SAME ended session.
const POST_END_UPLOAD_WINDOW_MS = Math.max(0, Number(process.env.POST_END_UPLOAD_WINDOW_MS ?? 900000) || 0);
function mediaUploadUntil(s) { return s.active ? null : (s.endedAt ? s.endedAt + POST_END_UPLOAD_WINDOW_MS : null); }
function mediaUploadOpen(s) { return !!s.active || (!!s.endedAt && Date.now() - s.endedAt < POST_END_UPLOAD_WINDOW_MS); }
function uploadClosed(res, s) {
  return res.status(409).json({ error: "upload_window_closed", sessionId: s.id, endedAt: s.endedAt || null, uploadsOpenUntil: mediaUploadUntil(s),
    message: "This SOS ended and its post-end media upload window (" + Math.round(POST_END_UPLOAD_WINDOW_MS / 60000) + " min, POST_END_UPLOAD_WINDOW_MS) has closed, so new chunks are no longer accepted. Send the final clip and any delayed clips inside the window; to allow more time, raise POST_END_UPLOAD_WINDOW_MS." });
}

app.post("/api/session/:id/audio", rawAudio, uploadAudio.any(),
  async (req, res) => {
    const s = sessions.get(req.params.id);
    if (!s) return res.status(404).json({ error: "no session" });
    if (!mediaUploadOpen(s)) return uploadClosed(res, s);
    const ev = await sessionMediaBilling(s);
    if (ev?.deny) { const mk = s.keyId && keysById.get(s.keyId); if (mk) logBillingDeny(mk, "/api/session/" + s.id + "/audio", ev.deny, s.id); return res.status(ev.deny.status).json(ev.deny.body); }
    const { buf } = bufFromReq(req);
    if (!buf || !buf.length) return res.status(400).json({ error: "no audio body" });
    const o = mediaUploadOpts(req);
    try {
      const saved = await saveMedia(s, "audio", buf, null, null, { seq: o.seq, idempotencyKey: o.idempotencyKey });
      res.json({ ok: true, file: saved.name, seq: saved.seq, bytes: saved.bytes, idempotent: !!saved.idempotent, count: s.audioFiles.length });
    }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.code, message: e.message }); res.status(500).json({ error: "write failed", detail: e.message }); }
  });

// Join saved audio chunks into one recording with ffmpeg (lossless concat when possible, re-encode when mixed).
async function concatAudioToFile(dir, chunks, out, outExt) {
  const list = out + ".list.txt";
  await fsp.writeFile(list, chunks.map((f) => "file '" + path.join(dir, f).replace(/'/g, "'\\''") + "'").join("\n"));
  await runFfmpeg(["-fflags", "+genpts", "-f", "concat", "-safe", "0", "-i", list, "-vn", "-c", "copy", ...(outExt === "webm" ? [] : ["-movflags", "+faststart"]), out]);
}
async function reencodeAudioToFile(dir, chunks, out) {
  const inputs = chunks.flatMap((f) => ["-i", path.join(dir, f)]);
  const fc = chunks.map((_, i) => `[${i}:a:0]aresample=48000,aformat=channel_layouts=mono[a${i}]`).join(";") + ";" + chunks.map((_, i) => `[a${i}]`).join("") + `concat=n=${chunks.length}:v=0:a=1[a]`;
  await runFfmpeg([...inputs, "-filter_complex", fc, "-map", "[a]", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", out]);
}
async function finalizeSessionAudio(s) {
  const dir = sessionAudioDir(s.id);
  const chunks = await listAudio(s.id);
  if (!chunks.length) throw mediaErr(400, "no_media", "No saved audio chunks for this session yet.");
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "sos-fin-"));
  try {
    const haveFf = await ffmpegAvailable();
    const exts = new Set(chunks.map((f) => extOf(f)));
    let outExt = exts.size === 1 ? [...exts][0] : "m4a";
    let out = path.join(tmp, "recording." + outExt);
    if (haveFf) {
      try { await concatAudioToFile(dir, chunks, out, outExt); }
      catch (e) {
        console.warn("finalize copy-concat failed, re-encoding:", s.id, e.message);
        outExt = "m4a"; out = path.join(tmp, "recording." + outExt);
        await reencodeAudioToFile(dir, chunks, out);
      }
    } else {
      if (exts.size !== 1 || !exts.has("webm")) throw mediaErr(501, "ffmpeg_unavailable", "ffmpeg is not installed on the server, so mixed or m4a chunks cannot be joined.");
      const buffers = [];
      for (const c of chunks) buffers.push(await fsp.readFile(path.join(dir, c)));
      await fsp.writeFile(out, Buffer.concat(buffers));
    }
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      if (/^recording\.(webm|m4a)$/.test(f)) await fsp.unlink(path.join(dir, f)).catch(() => {});
    }
    const recording = "recording." + outExt;
    await fsp.copyFile(out, path.join(dir, recording));
    const st = await fsp.stat(path.join(dir, recording));
    s.audioFiles = (s.audioFiles || []).filter((f) => !/^recording\./.test(f));
    s.audioFiles.push(recording);
    bg(db.q("DELETE FROM media_files WHERE session_id=$1 AND name LIKE 'recording.%'", [s.id]));
    bg(db.addMedia({ sessionId: s.id, kind: "audio", relPath: "audio/" + s.id + "/" + recording, name: recording, bytes: st.size, mime: outExt === "m4a" ? "audio/mp4" : "audio/webm", merged: true }));
    broadcast({ type: "audio", sessionId: s.id, file: recording, count: s.audioFiles.length });
    return { recording, chunks: chunks.length, bytes: st.size, codec: haveFf ? "ffmpeg" : "concat" };
  } finally { fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
}
app.post("/api/session/:id/audio/finalize", async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "no session" });
  try { res.json({ ok: true, ...(await finalizeSessionAudio(s)), keptChunks: true }); }
  catch (e) { res.status(e.status || 500).json({ error: e.code || "finalize_failed", message: e.message }); }
});

function sendFileRange(req, res, fp, type) {
  if (!fs.existsSync(fp)) return res.status(404).json({ error: "not found" });
  res.setHeader("Content-Type", type);
  res.setHeader("Accept-Ranges", "bytes");
  const stat = fs.statSync(fp);
  const m = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (m) {
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    res.status(206);
    res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + stat.size);
    res.setHeader("Content-Length", end - start + 1);
    fs.createReadStream(fp, { start, end }).pipe(res);
  } else {
    res.setHeader("Content-Length", stat.size);
    fs.createReadStream(fp).pipe(res);
  }
}
const AUDIO_RE = /^(chunk-\d+|recording)\.(webm|m4a)$/;
const VIDEO_RE = /^video-[a-z0-9_-]+-\d+\.(webm|mp4)$/i;
async function listAudio(id) {
  let files = []; try { files = (await fsp.readdir(sessionAudioDir(id))).filter((f) => /\.(webm|m4a)$/.test(f)); } catch {}
  return files.filter((f) => /^chunk-\d+\./.test(f)).sort(); // full recording kept on disk, hidden from lists
}
async function listVideo(id) {
  let files = []; try { files = (await fsp.readdir(sessionVideoDir(id))).filter((f) => VIDEO_RE.test(f)).sort(); } catch {}
  return files;
}
function sendAudio(req, res, s, file) {
  const safe = path.basename(file);
  if (!AUDIO_RE.test(safe)) return res.status(400).json({ error: "bad file" });
  sendFileRange(req, res, path.join(sessionAudioDir(s.id), safe), safe.endsWith(".m4a") ? "audio/mp4" : "audio/webm");
}
function sendVideo(req, res, s, file) {
  const safe = path.basename(file);
  if (!VIDEO_RE.test(safe)) return res.status(400).json({ error: "bad file" });
  sendFileRange(req, res, path.join(sessionVideoDir(s.id), safe), safe.endsWith(".mp4") ? "video/mp4" : "video/webm");
}

// admin-scoped session lookup
function adminSession(req, res, next) {
  const s = sessions.get(req.params.id);
  if (!s || !canSee(req.admin, s)) return res.status(404).json({ error: "no session" });
  req.sos = s; next();
}
app.get("/api/session/:id/audio", requireAdmin, adminSession, async (req, res) => {
  const s = req.sos;
  res.json({ files: (await listAudio(s.id)).map((f) => ({ name: f, url: "/api/session/" + s.id + "/audio/" + f })) });
});
app.get("/api/session/:id/audio/:file", requireAdmin, adminSession, (req, res) => sendAudio(req, res, req.sos, req.params.file));

app.post("/api/session/:id/video", rawVideo, uploadVideo.any(),
  async (req, res) => {
    const s = sessions.get(req.params.id);
    if (!s) return res.status(404).json({ error: "no session" });
    if (!mediaUploadOpen(s)) return uploadClosed(res, s);
    const ev = await sessionMediaBilling(s);
    if (ev?.deny) { const mk = s.keyId && keysById.get(s.keyId); if (mk) logBillingDeny(mk, "/api/session/" + s.id + "/video", ev.deny, s.id); return res.status(ev.deny.status).json(ev.deny.body); }
    const { buf } = bufFromReq(req);
    if (!buf || !buf.length) return res.status(400).json({ error: "no video body" });
    const o = mediaUploadOpts(req);
    try {
      const saved = await saveMedia(s, "video", buf, null, o.cam, { seq: o.seq, idempotencyKey: o.idempotencyKey });
      res.json({ ok: true, file: saved.name, cam: o.cam, seq: saved.seq, bytes: saved.bytes, idempotent: !!saved.idempotent, count: s.videoFiles.length });
    }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.code, message: e.message }); res.status(500).json({ error: "write failed", detail: e.message }); }
  });
app.get("/api/session/:id/video", requireAdmin, adminSession, async (req, res) => {
  const s = req.sos;
  res.json({ files: (await listVideo(s.id)).map((f) => ({ name: f, url: "/api/session/" + s.id + "/video/" + f })) });
});
app.get("/api/session/:id/video/:file", requireAdmin, adminSession, (req, res) => sendVideo(req, res, req.sos, req.params.file));

// ---- mark-to-export: join marked chunks into ONE file with ffmpeg ----
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
let _ffOk = null;
function ffmpegAvailable() {
  if (_ffOk !== null) return Promise.resolve(_ffOk);
  return new Promise((r) => {
    const p = spawn(FFMPEG, ["-version"]); p.on("error", () => r(_ffOk = false)); p.on("close", (c) => r(_ffOk = c === 0));
  });
}
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args]);
    let err = ""; p.stderr.on("data", (d) => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    p.on("error", reject);
    p.on("close", (c) => c === 0 ? resolve() : reject(new Error(err.trim().split("\n").slice(-3).join(" | ") || "ffmpeg exit " + c)));
  });
}
const extOf = (f) => path.extname(f).slice(1).toLowerCase();
app.get("/api/export/status", requireAdmin, async (req, res) => res.json({ ffmpeg: await ffmpegAvailable() }));
app.post("/api/session/:id/export", requireAdmin, adminSession, express.json({ limit: "1mb" }), async (req, res) => {
  const s = req.sos;
  const kind = req.body?.kind === "video" ? "video" : req.body?.kind === "audio" ? "audio" : null;
  if (!kind) return res.status(400).json({ error: "kind must be audio or video" });
  const re = kind === "audio" ? /^chunk-\d+\.(webm|m4a)$/ : VIDEO_RE;
  const dir = kind === "audio" ? sessionAudioDir(s.id) : sessionVideoDir(s.id);
  const files = [...new Set((Array.isArray(req.body?.files) ? req.body.files : []).map((f) => path.basename(String(f))))].filter((f) => re.test(f));
  if (!files.length) return res.status(400).json({ error: "no valid marked files" });
  if (files.length > 500) return res.status(400).json({ error: "too many files (max 500)" });
  // serial order = chunk/seq index (upload order); for video keep cam grouping stable
  const seq = (f) => parseInt((f.match(/(\d+)\.\w+$/) || [])[1] || "0", 10);
  files.sort((a, b) => seq(a) - seq(b) || a.localeCompare(b));
  for (const f of files) { try { await fsp.access(path.join(dir, f)); } catch { return res.status(404).json({ error: "missing " + f }); } }
  if (!(await ffmpegAvailable())) return res.status(501).json({ error: "ffmpeg not installed on server — install ffmpeg in the image (apk add ffmpeg) to join clips" });

  const exts = new Set(files.map(extOf));
  const same = exts.size === 1;
  const outExt = kind === "audio" ? (same && exts.has("m4a") ? "m4a" : (same ? "webm" : "m4a")) : (same ? [...exts][0] : "mp4");
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "sos-exp-"));
  const out = path.join(tmp, "out." + outExt);
  try {
    const list = path.join(tmp, "list.txt");
    await fsp.writeFile(list, files.map((f) => "file '" + path.join(dir, f).replace(/'/g, "'\\''") + "'").join("\n"));
    let ok = false;
    if (same) { // fast lossless join (same container/codec)
      try {
        await runFfmpeg(["-fflags", "+genpts", "-f", "concat", "-safe", "0", "-i", list, ...(kind === "video" ? [] : ["-vn"]), "-c", "copy", ...(outExt === "webm" ? [] : ["-movflags", "+faststart"]), out]);
        ok = true;
      } catch (e) { console.warn("export copy-concat failed, re-encoding:", e.message); }
    }
    if (!ok) { // mixed codecs / bad timestamps: re-encode via concat filter
      const fin = path.join(tmp, kind === "video" ? "out.mp4" : "out.m4a");
      const inputs = files.flatMap((f) => ["-i", path.join(dir, f)]);
      if (kind === "audio") {
        const fc = files.map((_, i) => `[${i}:a:0]aresample=48000,aformat=channel_layouts=mono[a${i}]`).join(";") + ";" + files.map((_, i) => `[a${i}]`).join("") + `concat=n=${files.length}:v=0:a=1[a]`;
        await runFfmpeg([...inputs, "-filter_complex", fc, "-map", "[a]", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", fin]);
      } else {
        // each video chunk must carry audio; if one lacks sound, pad with silence
        const parts = [], fc = [];
        for (let i = 0; i < files.length; i++) {
          const hasA = await new Promise((r) => { const p = spawn(FFMPEG, ["-hide_banner", "-i", path.join(dir, files[i])]); let o = ""; p.stderr.on("data", (d) => o += d); p.on("close", () => r(/Audio:/.test(o))); p.on("error", () => r(false)); });
          fc.push(`[${i}:v:0]scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p[v${i}]`);
          fc.push(hasA ? `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo[a${i}]` : `anullsrc=r=48000:cl=stereo,atrim=0:${await durOf(path.join(dir, files[i]))}[a${i}]`);
          parts.push(`[v${i}][a${i}]`);
        }
        const graph = fc.join(";") + ";" + parts.join("") + `concat=n=${files.length}:v=1:a=1[v][a]`;
        await runFfmpeg([...inputs, "-filter_complex", graph, "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", fin]);
      }
      return sendExport(res, fin, s.id, kind, tmp);
    }
    return sendExport(res, out, s.id, kind, tmp);
  } catch (e) {
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    console.error("export failed", s.id, e.message);
    res.status(500).json({ error: "join failed", detail: e.message });
  }
});
function durOf(fp) {
  return new Promise((r) => { const p = spawn(FFMPEG, ["-hide_banner", "-i", fp]); let o = ""; p.stderr.on("data", (d) => o += d);
    p.on("close", () => { const m = o.match(/Duration: (\d+):(\d+):([\d.]+)/); r(m ? (+m[1] * 3600 + +m[2] * 60 + +m[3]).toFixed(2) : "60"); }); p.on("error", () => r("60")); });
}
async function sendExport(res, fp, id, kind, tmp) {
  const ext = extOf(fp);
  const mime = kind === "audio" ? (ext === "m4a" ? "audio/mp4" : "audio/webm") : (ext === "mp4" ? "video/mp4" : "video/webm");
  const st = await fsp.stat(fp);
  res.setHeader("Content-Type", mime); res.setHeader("Content-Length", st.size);
  res.setHeader("Content-Disposition", `attachment; filename="sos-${id}-${kind}-joined.${ext}"`);
  const rs = fs.createReadStream(fp); rs.pipe(res);
  const clean = () => fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  rs.on("close", clean); res.on("close", clean);
}

// =====================================================================
// partner / integration API  (/api/partner/v1)
// =====================================================================
const P = "/api/partner/v1";
// ---- CORS + short-lived session upload tokens (browser chunk uploads) ----
const UPLOAD_TOKEN_TTL = Math.max(60, Math.min(14400, parseInt(process.env.UPLOAD_TOKEN_TTL_SECONDS || "1800", 10) || 1800));
const UPLOAD_TOKEN_SECRET = crypto.createHmac("sha256", SESSION_SECRET).update("ssos-upload-token-v1").digest();
function mintUploadToken(s) {
  const exp = Date.now() + UPLOAD_TOKEN_TTL * 1000;
  const body = Buffer.from(JSON.stringify({ sid: s.id, k: s.keyId, exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", UPLOAD_TOKEN_SECRET).update(body).digest("base64url");
  return { uploadToken: body + "." + sig, uploadTokenExpiresAt: exp, uploadTokenTtlSeconds: UPLOAD_TOKEN_TTL };
}
function verifyUploadToken(tok) {
  const [body, sig] = String(tok || "").split(".");
  if (!body || !sig) return null;
  const want = crypto.createHmac("sha256", UPLOAD_TOKEN_SECRET).update(body).digest("base64url");
  if (!safeEq(sig, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!p || typeof p.sid !== "string" || typeof p.exp !== "number" || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}
const CORS_ALLOW_HEADERS = "X-API-Key, Authorization, Content-Type, X-Session-Token, X-Read-Token, X-Sos-Cam, X-Chunk-Index, Idempotency-Key";
const CORS_ALLOW_METHODS = "GET, POST, PATCH, DELETE, OPTIONS";
// Preflight does not carry the API key: answer it with the origin echoed, then the real request checks the key's allowed origins.
app.options(P + "/*", (req, res) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    res.setHeader("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
    res.setHeader("Access-Control-Max-Age", "600");
  }
  res.status(204).end();
});
function partnerCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Content-Range, Accept-Ranges, Content-Length");
  }
}
// Browser callers (Origin header present) must come from the key's allowed origins.
function checkPartnerOrigin(req, res, k) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (originAllowed(k, origin)) { partnerCorsHeaders(req, res); return true; }
  res.status(403).json({ error: "origin_not_allowed", origin, message: "This browser origin is not in the key's allowed origins. Add it to the API key's Allowed origins, or call the API from your server." });
  return false;
}
// Media routes accept the secret API key (server-side) or a short-lived per-session upload token (browser).
function requirePartnerMedia(req, res, next) {
  const st = req.headers["x-session-token"];
  if (!st) return requirePartner(req, res, next);
  const p = verifyUploadToken(st);
  if (!p) return res.status(401).json({ error: "invalid_upload_token", message: "Upload token is invalid or expired. Mint a new one with POST /sessions/:id/upload-token." });
  if (req.params.id !== p.sid) return res.status(403).json({ error: "upload_token_session_mismatch", message: "This upload token belongs to another session." });
  const k = keysById.get(p.k);
  if (!k) return res.status(401).json({ error: "invalid_api_key" });
  if (!k.enabled) return res.status(401).json({ error: "api_key_disabled" });
  const s = sessions.get(req.params.id);
  if (!s || s.keyId !== k.id) return res.status(404).json({ error: "session_not_found" });
  if (!checkPartnerOrigin(req, res, k)) return;
  req.key = k; req.partner = k.partner; req.uploadToken = p;
  pendingLastUsed.set(k.id, Date.now());
  logActivity(req, res, k);
  next();
}
function extractKey(req) {
  let key = req.headers["x-api-key"] || "";
  const auth = req.headers.authorization || "";
  if (!key && /^Bearer\s+/i.test(auth)) key = auth.replace(/^Bearer\s+/i, "").trim();
  return String(key || "");
}
// Plain-language "what's missing / why it failed" for unsuccessful partner calls.
const ERR_HINTS = {
  missing_api_key: "No API key sent — add the X-API-Key header (or Authorization: Bearer …).",
  invalid_api_key: "API key not recognised — it may have been rotated or deleted.",
  api_key_disabled: "This API key is disabled (or in trash) — enable/restore it in Partners & Keys.",
  read_token_is_read_only: "A read token (ssos_pub_…) was used on a write call — use the secret API key instead.",
  invalid_token: "Read token not recognised — it may have been rotated.",
  origin_not_allowed: "Request origin isn't in this key's allowed origins list.",
  upload_window_closed: "Audio/video arrived after the post-end upload window (POST_END_UPLOAD_WINDOW_MS) closed — upload final/delayed clips sooner after end.",
  session_ended: "This SOS has already ended — start a new SOS (new external_ref or force_new:true).",
  metadata_too_large: "metadata body is too large — trim it.",
  lat_lng_required: "Missing location — body needs numeric lat and lng.",
  type_required: "Missing event type — body needs a \"type\" field.",
  no_audio_body: "Missing audio — the request body was empty.",
  no_video_body: "Missing video — the request body was empty.",
  operator_id_required: "Missing operator_id in the request body.",
  "bad kind": "Unknown media kind in the URL — use audio or video.",
  rate_limited: "Too many requests — slow down and retry.",
  unsupported_media: "The clip is not a WebM or MP4 file — upload one complete, playable WebM/MP4 clip per request (restart MediaRecorder about every 60 s; do not use timeslice fragments).",
  invalid_media: "The clip could not be read as media, or it has no audio/video stream — make sure each upload is a complete, playable clip.",
  chunk_conflict: "A different clip already exists at that seq — use a new seq, or send the same clip again with the same Idempotency-Key.",
  payload_too_large: "Clip is too large — audio max 25 MB, video max 40 MB per clip. Upload shorter clips (about 60 s).",
  bad_upload: "Upload form error — send one file field, or post the raw clip body with Content-Type audio/webm, audio/mp4, video/webm or video/mp4.",
  invalid_upload_token: "Upload token is invalid or expired — mint a new one with POST /sessions/:id/upload-token.",
  upload_token_session_mismatch: "This upload token belongs to another session.",
  no_media: "No saved audio chunks for this session yet.",
  ffmpeg_unavailable: "ffmpeg is not installed on the server, so mixed or m4a chunks cannot be joined.",
  no_client_linked: "This API key is not linked to a client account — assign it to a client in Clients.",
  plan_expired_or_missing: "The client has no active subscription (expired or not assigned) — assign or renew a package in Clients.",
  client_suspended: "The client account is suspended — reactivate it in Clients.",
  session_limit_reached: "The client reached its monthly session limit for its package — upgrade the package or wait for the next month.",
  storage_limit_reached: "The client reached its storage limit (all saved media, not per month) — upgrade the package or free space.",
  device_limit_reached: "The client reached its monthly device limit — upgrade the package.",
  concurrent_limit: "The client reached its concurrent active SOS limit — end an active session or upgrade the package.",
  api_key_limit_reached: "The client reached its package API key limit — upgrade the package.",
};
function activityHint(req, res, body) {
  const code = res.statusCode;
  if (code < 400) return { error: null, detail: null };
  const err = (body && typeof body.error === "string" ? body.error : null) || res.locals.partnerError || null;
  const id = req.params?.id || res.locals.sessionId || null;
  let detail;
  if (err === "session_not_found") detail = id ? `Session not found — no SOS with id/ref "${String(id).slice(0, 60)}" exists for this key. Check the session id from start.` : "Session not found for this key.";
  else if (err && ERR_HINTS[err]) detail = ERR_HINTS[err];
  else if (err && /required|missing/i.test(err)) detail = "Missing field: " + err.replace(/_/g, " ");
  else if (err) detail = (body?.message ? body.message : err.replace(/_/g, " "));
  else if (code === 404) detail = "Endpoint not found — check the URL path and method.";
  else if (code === 401) detail = "Not authorised — check the API key.";
  else if (code === 413) detail = "Request body too large.";
  else if (code >= 500) detail = "Server error — retry; if it persists contact support.";
  else detail = "Request rejected (" + code + ").";
  return { error: err, detail: String(detail).slice(0, 300) };
}
function logActivity(req, res, k) {
  const json = res.json.bind(res);
  res.json = (b) => { res.locals._body = b; return json(b); };
  res.on("finish", () => {
    const h = activityHint(req, res, res.locals._body);
    bg(db.q("INSERT INTO partner_activity(key_id,method,endpoint,session_id,status,ip,error,detail) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [k.id, req.method, (req.baseUrl + req.path).replace(P, "").slice(0, 200), req.params?.id || res.locals.sessionId || null, res.statusCode, req.ip || null, h.error, h.detail]));
  });
}
function requirePartner(req, res, next) {
  const key = extractKey(req);
  if (!key) return res.status(401).json({ error: "missing_api_key" });
  if (key.startsWith("ssos_pub_")) return res.status(403).json({ error: "read_token_is_read_only" });
  const k = keysByHash.get(sha256(key));
  if (!k) return res.status(401).json({ error: "invalid_api_key" });
  if (!k.enabled) return res.status(401).json({ error: "api_key_disabled" });
  if (!checkPartnerOrigin(req, res, k)) return;
  req.key = k; req.partner = k.partner;
  pendingLastUsed.set(k.id, Date.now());
  logActivity(req, res, k);
  next();
}
function partnerSession(req, res, next) {
  const s = sessions.get(req.params.id);
  if (!s || s.keyId !== req.key.id) return res.status(404).json({ error: "session_not_found" });
  req.sos = s; next();
}
function partnerView(s) {
  return {
    sessionId: s.id, externalRef: s.externalRef || null, deviceId: s.deviceId, appId: s.source, partner: s.partner || null,
    user: s.user || null, active: !!s.active, status: s.status, createdAt: s.createdAt, endedAt: s.endedAt || null,
    endedBy: s.endedBy || null, lastLocation: s.locations.at(-1) || s.lastLocation || null,
    locationCount: s.locations.length, nearbyCount: (s.nearby || []).length || s.nearbyCount || 0,
    audioCount: (s.audioFiles || []).filter((f) => f.startsWith("chunk-")).length,
    videoCount: (s.videoFiles || []).length,
    mediaUploadOpen: mediaUploadOpen(s), mediaUploadUntil: mediaUploadUntil(s),
  };
}
async function sendWebhook(k, url, event, payload) {
  const body = JSON.stringify({ event, ...payload });
  const sig = "sha256=" + crypto.createHmac("sha256", k.webhook_secret).update(body).digest("hex");
  try {
    const r = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", "X-SSOS-Signature": sig, "X-SSOS-Event": event, "X-NSS-Signature": sig, "X-NSS-Event": event, "User-Agent": "SmartSOS-Webhook/1" } });
    return { ok: r.ok, status: r.status };
  } catch (e) { console.error("webhook failed", k.partner, event, e.message); return { ok: false, error: e.message }; }
}
function notifyPartner(s, event, extra = {}) {
  const k = s?.keyId && keysById.get(s.keyId);
  if (!k || !k.enabled) return;
  const urls = new Set([k.webhook_url, s.callbackUrl].filter(Boolean));
  for (const url of urls) sendWebhook(k, url, event, { ts: Date.now(), session: partnerView(s), ...extra });
}

app.get(P + "/ping", requirePartner, (req, res) => res.json({ ok: true, partner: req.partner, org: req.key.org_name }));

app.post(P + "/sessions", requirePartner, billingGuard("sos"), async (req, res) => {
  const b = req.body || {};
  const ext = b.external_ref ? String(b.external_ref).slice(0, 128) : null;
  if (ext) {
    for (const s of sessions.values())
      if (s.keyId === req.key.id && s.externalRef === ext) {
        if (!s.active && !b.force_new) return res.status(409).json({ error: "session_ended", sessionId: s.id, external_ref: ext, endedAt: s.endedAt || null, message: "This external_ref belongs to an ended SOS. Use a new external_ref (or force_new:true) to open a new SOS." });
        if (s.active) {
          const out = { ...partnerView(s), ...mintUploadToken(s), duplicate: true };
          if (b.want_livekit) out.livekit = await mintFor(s, partnerIdentity(req, s, "publisher", b.device_id), { canPublish: true, canSubscribe: false });
          return res.json(out);
        }
      }
    if (!b.force_new) {
      try {
        const r = await db.q("SELECT id, ended_at FROM sessions WHERE key_id=$1 AND external_ref=$2 AND active=false ORDER BY started_at DESC LIMIT 1", [req.key.id, ext]);
        if (r.rowCount) return res.status(409).json({ error: "session_ended", sessionId: r.rows[0].id, external_ref: ext, endedAt: Number(r.rows[0].ended_at) || null, message: "This external_ref belongs to an ended SOS. Use a new external_ref (or force_new:true) to open a new SOS." });
      } catch (e) { console.error("external_ref check", e.message); return res.status(503).json({ error: "db_unavailable" }); }
    }
  }
  const id = crypto.randomUUID().slice(0, 8);
  const appId = String(b.app_id || req.partner).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40) || req.partner;
  const s = {
    id, deviceId: String(b.device_id || "unknown-device").slice(0, 128),
    decoyName: String(b.user?.name || b.app_name || appId).slice(0, 80),
    source: appId, partner: req.partner, keyId: req.key.id, ownerAdminId: req.key.owner_admin_id || null, externalRef: ext,
    user: b.user && typeof b.user === "object" ? b.user : null,
    metadata: b.metadata && typeof b.metadata === "object" ? b.metadata : null,
    callbackUrl: typeof b.callback_url === "string" && /^https:\/\//.test(b.callback_url) ? b.callback_url : null,
    room: newRoomName(id), createdAt: Date.now(), endedAt: null, active: true,
    status: "SOS triggered (" + appId + ")", locations: [], nearby: [], audioFiles: [], videoFiles: [], events: [],
  };
  if (JSON.stringify(s.user || {}).length + JSON.stringify(s.metadata || {}).length > 16000)
    return res.status(413).json({ error: "metadata_too_large" });
  if (typeof b.lat === "number" && typeof b.lng === "number") s.locations.push({ lat: b.lat, lng: b.lng, acc: b.acc ?? null, ts: Date.now() });
  if (Array.isArray(b.nearby)) s.nearby = b.nearby.slice(0, MAX_NEARBY);
  sessions.set(id, s);
  res.locals.sessionId = id;
  await persist(s);
  await recordSessionCreated(req.key, s, req.billingOverage);
  if (s.locations.length) bg(db.addLocations(id, s.locations));
  if (s.nearby.length) bg(db.addNearby(id, s.nearby));
  broadcast({ type: "alert", session: publicSession(s) });
  const out = { ...partnerView(s), ...mintUploadToken(s) };
  await lkCreateRoom(s.room);
  if (b.want_livekit) out.livekit = await mintFor(s, partnerIdentity(req, s, "publisher", b.device_id), { canPublish: true, canSubscribe: false });
  notifyPartner(s, "session.created");
  res.status(201).json(out);
});
app.get(P + "/sessions", requirePartner, (req, res) => {
  const list = [...sessions.values()].filter((s) => s.keyId === req.key.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100);
  res.json({ sessions: list.map(partnerView) });
});
app.get(P + "/sessions/:id", requirePartner, partnerSession, (req, res) => res.json(partnerView(req.sos)));
app.post(P + "/sessions/:id/location", requirePartner, partnerSession, billingGuard("continue"), (req, res) => {
  const pts = (Array.isArray(req.body?.points) ? req.body.points : [req.body || {}]).slice(0, 100)
    .filter((p) => typeof p.lat === "number" && typeof p.lng === "number")
    .map((p) => ({ lat: p.lat, lng: p.lng, acc: p.acc ?? null, ts: typeof p.ts === "number" ? p.ts : Date.now(), ...(typeof p.speed === "number" ? { speed: p.speed } : {}) }));
  if (!pts.length) return res.status(400).json({ error: "lat_lng_required" });
  addLocationPoints(req.sos, pts);
  res.json({ ok: true, added: pts.length });
});
app.post(P + "/sessions/:id/nearby", requirePartner, partnerSession, billingGuard("continue"), (req, res) => {
  setNearby(req.sos, Array.isArray(req.body?.devices) ? req.body.devices.slice(0, MAX_NEARBY) : []);
  res.json({ ok: true, count: req.sos.nearby.length });
});
app.post(P + "/sessions/:id/events", requirePartner, partnerSession, billingGuard("continue"), (req, res) => {
  const s = req.sos;
  const type = String(req.body?.type || "").slice(0, 60);
  if (!type) return res.status(400).json({ error: "type_required" });
  const ev = { type, message: req.body?.message ? String(req.body.message).slice(0, 500) : null, data: req.body?.data ?? null, ts: Date.now() };
  s.events.push(ev);
  while (s.events.length > 500) s.events.shift();
  s.status = ev.message ? type + ": " + ev.message : type;
  bg(db.addEvent(s.id, ev));
  persist(s);
  broadcast({ type: "status", sessionId: s.id, event: ev, session: publicSession(s) });
  res.json({ ok: true });
});
// Short-lived upload token for browser chunk uploads (keeps the secret API key off the browser).
app.post(P + "/sessions/:id/upload-token", requirePartner, partnerSession, (req, res) => res.json({ ...mintUploadToken(req.sos), sessionId: req.sos.id }));
// Audio/video chunks: API key (server) or X-Session-Token (browser). Raw body or any multipart file field.
app.post(P + "/sessions/:id/audio", requirePartnerMedia, partnerSession, billingGuard("media"), rawAudio, uploadAudio.any(),
  async (req, res) => {
    if (!mediaUploadOpen(req.sos)) return uploadClosed(res, req.sos);
    const { buf } = bufFromReq(req);
    if (!buf || !buf.length) return res.status(400).json({ error: "no_audio_body" });
    const o = mediaUploadOpts(req);
    try {
      const saved = await saveMedia(req.sos, "audio", buf, null, null, { seq: o.seq, idempotencyKey: o.idempotencyKey });
      res.json({ ok: true, file: saved.name, seq: saved.seq, bytes: saved.bytes, mime: saved.mime, idempotent: !!saved.idempotent });
    }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.code, message: e.message }); res.status(500).json({ error: "write_failed", message: e.message }); }
  });
app.post(P + "/sessions/:id/video", requirePartnerMedia, partnerSession, billingGuard("media"), rawVideo, uploadVideo.any(),
  async (req, res) => {
    if (!mediaUploadOpen(req.sos)) return uploadClosed(res, req.sos);
    const { buf } = bufFromReq(req);
    if (!buf || !buf.length) return res.status(400).json({ error: "no_video_body" });
    const o = mediaUploadOpts(req);
    try {
      const saved = await saveMedia(req.sos, "video", buf, null, o.cam, { seq: o.seq, idempotencyKey: o.idempotencyKey });
      res.json({ ok: true, file: saved.name, cam: o.cam, seq: saved.seq, bytes: saved.bytes, mime: saved.mime, idempotent: !!saved.idempotent });
    }
    catch (e) { if (e.status) return res.status(e.status).json({ error: e.code, message: e.message }); res.status(500).json({ error: "write_failed", message: e.message }); }
  });
// Saved media: list clips, download a clip (chunk or merged recording), and join audio chunks into one recording.
app.get(P + "/sessions/:id/media", requirePartnerMedia, partnerSession, async (req, res) => {
  const s = req.sos;
  const info = async (kind, files) => Promise.all(files.map(async (f) => {
    const st = await fsp.stat(path.join(kind === "audio" ? sessionAudioDir(s.id) : sessionVideoDir(s.id), f)).catch(() => null);
    return { name: f, kind, bytes: st ? st.size : null, url: P + "/sessions/" + s.id + "/media/" + kind + "/" + f };
  }));
  res.json({ sessionId: s.id, audio: await info("audio", await listAudio(s.id)), video: await info("video", await listVideo(s.id)),
    recording: (s.audioFiles || []).find((f) => /^recording\./.test(f)) || null,
    mediaUploadOpen: mediaUploadOpen(s), mediaUploadUntil: mediaUploadUntil(s) });
});
app.get(P + "/sessions/:id/media/:kind/:file", requirePartnerMedia, partnerSession, (req, res) => {
  const s = req.sos;
  if (req.params.kind === "audio") return sendAudio(req, res, s, req.params.file);
  if (req.params.kind === "video") return sendVideo(req, res, s, req.params.file);
  res.status(400).json({ error: "bad_kind" });
});
app.post(P + "/sessions/:id/audio/finalize", requirePartnerMedia, partnerSession, billingGuard("continue"), async (req, res) => {
  try { res.json({ ok: true, ...(await finalizeSessionAudio(req.sos)), keptChunks: true }); }
  catch (e) { res.status(e.status || 500).json({ error: e.code || "finalize_failed", message: e.message }); }
});
function partnerIdentity(req, s, role, raw) {
  const tag = String(raw || (role === "publisher" ? s.deviceId : "") || "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64) || "anon";
  return (role === "publisher" ? "pub-" : "viewer-") + req.partner + "-" + tag;
}
app.post(P + "/sessions/:id/livekit/publisher", requirePartner, partnerSession, billingGuard("continue"), async (req, res) => {
  const s = req.sos;
  if (!s.active) return res.status(409).json({ error: "session_ended", sessionId: s.id });
  res.json(await mintFor(s, partnerIdentity(req, s, "publisher", req.body?.device_id), { canPublish: true, canSubscribe: false }));
});
app.post(P + "/sessions/:id/livekit/viewer", requirePartner, partnerSession, billingGuard("continue"), async (req, res) => {
  const s = req.sos;
  if (!s.active) return res.status(409).json({ error: "session_ended", sessionId: s.id });
  if (!req.body?.operator_id) return res.status(400).json({ error: "operator_id_required" });
  res.json(await mintFor(s, partnerIdentity(req, s, "viewer", req.body.operator_id), { canPublish: false, canSubscribe: true }));
});
app.post(P + "/sessions/:id/end", requirePartner, partnerSession, billingGuard("continue"), (req, res) => {
  const s = req.sos;
  if (s.active) {
    const why = req.body?.reason ? String(req.body.reason).slice(0, 120) : "";
    endSessionObj(s, "ended by " + s.partner + (why ? " (" + why + ")" : ""), "partner");
    broadcast({ type: "ended", sessionId: s.id, by: "partner", session: publicSession(s) });
  }
  res.json(partnerView(s));
});

// =====================================================================
// partner display feed (read token for websites, or API key server-side)
// =====================================================================
const feedSubs = new Map();   // keyId -> Set<res>
const feedRing = new Map();   // keyId -> [{id, event, data}]
let feedSeq = Date.now();
function originAllowed(k, origin) {
  const list = k.allowed_origins || [];
  return list.includes("*") || list.includes(String(origin).replace(/\/+$/, ""));
}
function feedAuth(req, res, next) {
  const origin = req.headers.origin;
  const token = String(req.query.token || req.headers["x-read-token"] || "");
  let k = null, viaToken = false;
  if (token) { k = [...keysById.values()].find((x) => safeEq(x.read_token, token)); viaToken = true; }
  else { const key = extractKey(req); if (key) k = keysByHash.get(sha256(key)); }
  if (!k) return res.status(401).json({ error: "invalid_token" });
  if (!k.enabled) return res.status(401).json({ error: "api_key_disabled" });
  if (origin) {
    if (viaToken && !originAllowed(k, origin)) return res.status(403).json({ error: "origin_not_allowed", origin });
    if (originAllowed(k, origin) || viaToken) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); }
  }
  req.key = k;
  if (req.path.indexOf("/stream") < 0 && req.path.indexOf("/media/") < 0) logActivity(req, res, k);
  next();
}
function feedSessionView(s, token) {
  const v = partnerView(s);
  const q = token ? "?token=" + encodeURIComponent(token) : "";
  v.audio = (s.audioFiles || []).filter((f) => f.startsWith("chunk-")).sort().map((f) => P + "/feed/sessions/" + s.id + "/media/audio/" + f + q);
  v.video = (s.videoFiles || []).slice().sort().map((f) => P + "/feed/sessions/" + s.id + "/media/video/" + f + q);
  const rec = (s.audioFiles || []).find((f) => /^recording\./.test(f));
  v.recording = rec ? P + "/feed/sessions/" + s.id + "/media/audio/" + rec + q : null;
  return v;
}
app.get(P + "/feed/sessions", feedAuth, (req, res) => {
  const limit = Math.min(200, parseInt(req.query.limit, 10) || 50);
  const tok = req.query.token ? String(req.query.token) : "";
  const list = [...sessions.values()].filter((s) => s.keyId === req.key.id)
    .filter((s) => req.query.active === "1" ? s.active : true)
    .sort((a, b) => (b.active - a.active) || (b.createdAt - a.createdAt)).slice(0, limit);
  res.json({ org: req.key.org_name, sessions: list.map((s) => feedSessionView(s, tok)) });
});
app.get(P + "/feed/sessions/:id", feedAuth, async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s || s.keyId !== req.key.id) return res.status(404).json({ error: "session_not_found" });
  await db.hydrate(s);
  const v = feedSessionView(s, req.query.token ? String(req.query.token) : "");
  v.locations = s.locations; v.nearby = s.nearby; v.events = s.events;
  res.json(v);
});
app.get(P + "/feed/sessions/:id/media/:kind/:file", feedAuth, (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s || s.keyId !== req.key.id) return res.status(404).json({ error: "session_not_found" });
  if (req.params.kind === "audio") return sendAudio(req, res, s, req.params.file);
  if (req.params.kind === "video") return sendVideo(req, res, s, req.params.file);
  res.status(400).json({ error: "bad kind" });
});
app.get(P + "/feed/stream", feedAuth, (req, res) => {
  const k = req.key;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.write("retry: 3000\n\n");
  const last = Number(req.headers["last-event-id"] || req.query.lastEventId || 0);
  const ring = feedRing.get(k.id) || [];
  if (last) for (const e of ring) if (e.id > last) res.write(`id: ${e.id}\nevent: ${e.event}\ndata: ${e.data}\n\n`);
  const tok = req.query.token ? String(req.query.token) : "";
  const snapshot = [...sessions.values()].filter((s) => s.keyId === k.id && s.active).map((s) => feedSessionView(s, tok));
  res.write(`event: snapshot\ndata: ${JSON.stringify({ sessions: snapshot })}\n\n`);
  if (!feedSubs.has(k.id)) feedSubs.set(k.id, new Set());
  feedSubs.get(k.id).add(res);
  const hb = setInterval(() => res.write(": hb " + Date.now() + "\n\n"), 25000);
  req.on("close", () => { clearInterval(hb); feedSubs.get(k.id)?.delete(res); });
});
function closeFeedSubscribers(keyId) { for (const r of feedSubs.get(keyId) || []) { try { r.end(); } catch {} } feedSubs.delete(keyId); }
function feedEmit(s, msg) {
  if (!s?.keyId) return;
  const map = { alert: "session.created", location: "location", nearby: "nearby", status: "event", audio: "media", video: "media", ended: "session.ended" };
  const event = map[msg.type]; if (!event) return;
  const payload = { sessionId: s.id, session: partnerView(s) };
  if (msg.type === "location") payload.point = msg.point;
  if (msg.type === "nearby") payload.devices = msg.devices;
  if (msg.type === "status") payload.event = msg.event;
  if (msg.type === "audio" || msg.type === "video") Object.assign(payload, { kind: msg.type, file: msg.file, cam: msg.cam || null,
    path: P + "/feed/sessions/" + s.id + "/media/" + msg.type + "/" + msg.file });
  const e = { id: ++feedSeq, event, data: JSON.stringify(payload) };
  const ring = feedRing.get(s.keyId) || []; ring.push(e); while (ring.length > 200) ring.shift(); feedRing.set(s.keyId, ring);
  for (const r of feedSubs.get(s.keyId) || []) r.write(`id: ${e.id}\nevent: ${e.event}\ndata: ${e.data}\n\n`);
}

// =====================================================================
// admin session endpoints
// =====================================================================
app.get("/api/sessions", requireAdmin, (req, res) => {
  res.json({ sessions: [...sessions.values()].filter((s) => canSee(req.admin, s)).map((s) => publicSession(s)) });
});
app.get("/api/session/:id", requireAdmin, adminSession, async (req, res) => {
  await db.hydrate(req.sos);
  res.json(publicSession(req.sos, true));
});
app.get("/api/session/:id/listen-token", requireAdmin, adminSession, async (req, res) => {
  if (!req.sos.active) return res.status(409).json({ error: "session_ended" });
  const lk = await mintFor(req.sos, "admin-" + req.admin.username + "-" + hex(2), { canPublish: false, canSubscribe: true });
  res.json({ livekitUrl: LIVEKIT_URL, ...lk });
});
app.post("/api/session/:id/end", requireAdmin, adminSession, (req, res) => {
  const s = req.sos;
  if (s.active) endSessionObj(s, "ended by admin");
  broadcast({ type: "ended", sessionId: s.id, by: "admin", session: publicSession(s) });
  res.json({ ok: true, active: s.active, status: s.status });
});

function endSessionObj(s, status, by) {
  s.active = false;
  s.status = status;
  s.endedAt = Date.now();
  s.endedBy = by || (/admin/.test(status) ? "admin" : "device");
  // E + B: kick everyone out of the live room and retire its name (old JWTs now target a dead room).
  const old = s.room;
  if (old) { retiredRooms.add(old); lkDeleteRoom(old); }
  s.room = newRoomName(s.id) + "-x";
  persist(s);
  notifyPartner(s, "session.ended", { endedBy: s.endedBy });
}

function publicSession(s, full = false) {
  const base = {
    id: s.id, deviceId: s.deviceId, decoyName: s.decoyName, source: s.source || "unknown", room: s.room,
    createdAt: s.createdAt, endedAt: s.endedAt || null, active: s.active, status: s.status,
    lastLocation: s.locations.at(-1) || s.lastLocation || null,
    nearbyCount: (s.nearby || []).length || s.nearbyCount || 0,
    hasAudio: (s.audioFiles || []).length > 0, hasVideo: (s.videoFiles || []).length > 0,
    duration: s.endedAt && s.createdAt ? s.endedAt - s.createdAt : null,
    partner: s.partner || null, keyId: s.keyId || null,
    org: s.keyId && keysById.get(s.keyId) ? keysById.get(s.keyId).org_name : (s.partner || null),
  };
  if (full) {
    base.locations = s.locations; base.nearby = s.nearby;
    base.audioFiles = s.audioFiles || []; base.videoFiles = s.videoFiles || [];
    if (s.partner) { base.externalRef = s.externalRef || null; base.user = s.user || null; base.metadata = s.metadata || null; base.events = s.events || []; }
  }
  return base;
}

async function mintToken(room, identity, grants, ttl = LIVEKIT_TOKEN_TTL) {
  const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, { identity, ttl });
  at.addGrant({ room, roomJoin: true, roomCreate: false, canPublish: grants.canPublish, canSubscribe: grants.canSubscribe, canPublishData: !!grants.canPublish });
  return await at.toJwt();
}
async function mintFor(s, identity, grants) {
  const expiresAt = Date.now() + LIVEKIT_TOKEN_TTL * 1000;
  const token = await mintToken(s.room, identity, grants);
  return { url: LIVEKIT_URL, room: s.room, token, expiresAt, ttlSeconds: LIVEKIT_TOKEN_TTL, identity };
}
function isLiveRoom(room) {
  if (retiredRooms.has(room)) return false;
  for (const s of sessions.values()) if (s.room === room) return !!s.active;
  return false;
}
async function lkCreateRoom(room) {
  try { await roomSvc.createRoom({ name: room, emptyTimeout: 600, departureTimeout: 120 }); }
  catch (e) { console.warn("livekit createRoom failed", room, e.message); }
}
async function lkDeleteRoom(room, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const parts = await roomSvc.listParticipants(room).catch(() => []);
      for (const p of parts) await roomSvc.removeParticipant(room, p.identity).catch(() => {});
      await roomSvc.deleteRoom(room); return true;
    } catch (e) {
      if (/not.?found|404/i.test(e.message || "")) return true;
      console.warn("livekit deleteRoom retry", room, e.message);
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  return false;
}
export const __test = { mintToken, isLiveRoom, newRoomName };

app.get("/healthz", async (req, res) => {
  try { await db.q("SELECT 1"); res.json({ ok: true, db: true }); } catch { res.status(503).json({ ok: false, db: false }); }
});
// =====================================================================
// public site: home, docs, login, signup, robots/sitemap/llms (SEO + LLM readable)
// =====================================================================
const PUBLIC_DIR = path.join(__dirname, "public");
const PUBLIC_URL = String(process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const htmlEsc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const jsonLd = (obj) => JSON.stringify(obj).replace(/</g, "\\u003c");
function baseUrl(req) { return PUBLIC_URL || (req.protocol + "://" + req.get("host")); }
function renderPage(res, file, vars = {}, status = 200) {
  try {
    let html = fs.readFileSync(path.join(PUBLIC_DIR, file), "utf8");
    for (const [k, v] of Object.entries(vars)) html = html.split("{{" + k + "}}").join(String(v));
    res.status(status).type("html").send(html);
  } catch (e) { console.error("page render failed", file, e.message); res.status(500).send("Page unavailable"); }
}
const PKG_TAGLINES = {
  starter: "For small teams and single sites",
  growth: "For growing security operations",
  pro: "For large networks and high volume",
};
function packageCardHtml(p, featured) {
  const feats = [
    `${p.maxDevices} devices`,
    `${p.maxSessions} SOS sessions / month`,
    `${p.maxStorageGb} GB storage (total saved media)`,
    `${p.maxApiKeys} API key${p.maxApiKeys === 1 ? "" : "s"}`,
    `${p.maxConcurrent} concurrent live SOS`,
    `${p.mediaRetentionDays}-day media retention`,
  ];
  return `<article class="pkg-card${featured ? " featured" : ""}">
    <div class="pkg-top"><h3>${htmlEsc(p.name)}</h3>${featured ? '<span class="pkg-badge">Most popular</span>' : ""}</div>
    <p class="pkg-tag">${htmlEsc(PKG_TAGLINES[p.slug] || "Smart SOS protection")}</p>
    <div class="pkg-price">$${Number(p.priceMonthly)}<span>/month</span></div>
    <ul class="pkg-feats">${feats.map((f) => `<li><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>${htmlEsc(f)}</li>`).join("")}</ul>
    <a class="btn ${featured ? "primary" : ""}" href="/signup">Get started</a>
    <p class="pkg-extra">Overage option: $${Number(p.overageSessionPrice)}/extra session · $${Number(p.overageDevicePrice)}/extra device · $${Number(p.overageGbPrice)}/extra GB</p>
  </article>`;
}
function packageOffersLd(packages, base) {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Smart SOS",
    applicationCategory: "SecurityApplication",
    operatingSystem: "Web, Android, iOS",
    url: base + "/",
    description: "Smart SOS is a personal safety and emergency alert platform with live location tracking, live audio and video, a discreet SOS app, and a partner API for security and response teams.",
    offers: packages.map((p) => ({
      "@type": "Offer", name: p.name + " package", price: String(p.priceMonthly), priceCurrency: "USD", url: base + "/signup",
      description: `${p.maxDevices} devices, ${p.maxSessions} SOS sessions per month, ${p.maxStorageGb} GB storage, ${p.maxApiKeys} API key(s), ${p.maxConcurrent} concurrent SOS, ${p.mediaRetentionDays}-day media retention`,
    })),
  };
}
app.get("/", async (req, res) => {
  const base = baseUrl(req);
  let packages = [];
  try { packages = (await db.q("SELECT * FROM packages WHERE is_active=true ORDER BY price_monthly, name")).rows.map(packageView); } catch (e) { console.error("home packages failed", e.message); }
  renderPage(res, "home.html", {
    BASE: base,
    PACKAGES: packages.map((p) => packageCardHtml(p, p.slug === "growth")).join("\n"),
    APP_LD: jsonLd(packageOffersLd(packages, base)),
    YEAR: String(new Date().getFullYear()),
  });
});
app.get(["/docs", "/docs/"], (req, res) => renderPage(res, "docs.html", { BASE: baseUrl(req) }));
app.get("/login", async (req, res) => {
  if (await adminFromCookie(req.cookies?.sg_session)) return res.redirect("/app");
  renderPage(res, "login.html", { BASE: baseUrl(req) });
});
app.get("/signup", async (req, res) => {
  if (await adminFromCookie(req.cookies?.sg_session)) return res.redirect("/app");
  renderPage(res, "signup.html", { BASE: baseUrl(req) });
});
app.get(["/app", "/app/"], (req, res) => res.sendFile(path.join(PUBLIC_DIR, "app.html")));
app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /app\n\nSitemap: ${baseUrl(req)}/sitemap.xml\n`);
});
app.get("/sitemap.xml", (req, res) => {
  const base = baseUrl(req), today = dateStr();
  const urls = [["/", "1.0", "weekly"], ["/docs", "0.9", "weekly"], ["/signup", "0.6", "monthly"], ["/login", "0.3", "monthly"]];
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls.map(([p, pr, cf]) => `  <url><loc>${base}${p}</loc><lastmod>${today}</lastmod><changefreq>${cf}</changefreq><priority>${pr}</priority></url>`).join("\n") + `\n</urlset>\n`);
});
for (const f of ["llms.txt", "llms-full.txt"]) {
  app.get("/" + f, (req, res) => {
    try { res.type("text/plain").send(fs.readFileSync(path.join(PUBLIC_DIR, f), "utf8").split("{{BASE}}").join(baseUrl(req))); }
    catch { res.status(404).send("Not found"); }
  });
}
app.use(express.static(path.join(__dirname, "public")));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && /^LIMIT_/.test(err.code || "")) {
    if (err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "payload_too_large", message: "Clip is too large. Audio max 25 MB per clip, video max 40 MB per clip. Upload shorter clips (about 60 s)." });
    return res.status(400).json({ error: "bad_upload", message: "Upload form error (" + (err.message || err.code) + "). Send one file field, or post the raw clip body with Content-Type audio/webm, audio/mp4, video/webm or video/mp4." });
  }
  if (err && (err.type === "entity.too.large" || err.status === 413)) return res.status(413).json({ error: "payload_too_large", message: "Request body is too large. Audio max 25 MB per clip, video max 40 MB per clip." });
  console.error("error", req.method, req.path, err.message);
  res.status(err.status || 500).json({ error: err.status ? err.message : "server_error" });
});

// =====================================================================
// admin WebSocket (filtered per admin)
// =====================================================================
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const clients = new Set();
wss.on("connection", async (ws, req) => {
  const a = await adminFromCookie(parseCookie(req.headers.cookie)?.sg_session);
  if (!a) { ws.close(1008, "unauthorized"); return; }
  const c = { ws, admin: a };
  clients.add(c);
  ws.send(JSON.stringify({ type: "hello", sessions: [...sessions.values()].filter((s) => canSee(a, s)).map((s) => publicSession(s)) }));
  ws.on("close", () => clients.delete(c));
});
function broadcast(msg) {
  const s = sessions.get(msg.sessionId || msg.session?.id);
  const data = JSON.stringify(msg);
  for (const c of clients) if (c.ws.readyState === c.ws.OPEN && canSee(c.admin, s)) c.ws.send(data);
  feedEmit(s, msg);
}
function parseCookie(str) {
  if (!str) return {};
  return Object.fromEntries(str.split(";").map((c) => {
    const i = c.indexOf("=");
    return [c.slice(0, i).trim(), decodeURIComponent(c.slice(i + 1))];
  }));
}

server.listen(PORT, () => {
  console.log("Smart SOS server on :" + PORT + "  (LiveKit: " + LIVEKIT_URL + ", DATA_DIR: " + DATA_DIR + ")");
});
