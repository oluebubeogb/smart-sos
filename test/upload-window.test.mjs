// Post-end upload window test. Start the server with a short window (MEDIA_PROBE=0 accepts the header-only test clip):
//   MEDIA_PROBE=0 POST_END_UPLOAD_WINDOW_MS=3000 node server.js
//   BASE=http://127.0.0.1:7474 API_KEY=ssos_live_… WINDOW_MS=3000 node test/upload-window.test.mjs
const BASE = process.env.BASE || "http://127.0.0.1:7474";
const KEY = process.env.API_KEY, WIN = Number(process.env.WINDOW_MS || 3000);
const P = BASE + "/api/partner/v1";
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const H = { "x-api-key": KEY };
const post = (p, body, type = "application/json") => fetch(P + p, { method: "POST", headers: { ...H, "content-type": type }, body });
const clip = Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.alloc(16)]); // WebM/EBML header + padding
const c = await (await post("/sessions", JSON.stringify({ external_ref: "win-" + Date.now(), device_id: "dev-w" }))).json();
const id = c.sessionId;
await post("/sessions/" + id + "/end", "{}");
const v = await (await fetch(P + "/sessions/" + id, { headers: H })).json();
ok(v.active === false && v.mediaUploadOpen === true && v.mediaUploadUntil > Date.now(), "ended session reports upload window open");
const a = await post("/sessions/" + id + "/audio", clip, "audio/webm");
ok(a.status === 200, "audio within window → 200 (" + a.status + ")");
const vd = await post("/sessions/" + id + "/video?cam=rear", clip, "video/webm");
ok(vd.status === 200, "video within window → 200 (" + vd.status + ")");
const bad = await post("/sessions/" + id + "/audio", Buffer.from("this is not a webm clip"), "audio/webm");
ok(bad.status === 415, "garbage audio → 415 unsupported_media (" + bad.status + ")");
const s1 = await post("/sessions/" + id + "/audio?seq=5", clip, "audio/webm");
const b1 = await s1.json().catch(() => ({}));
ok(s1.status === 200 && b1.seq === 5, "seq 5 honoured (" + s1.status + ", seq " + b1.seq + ")");
const idemH = { ...H, "content-type": "audio/webm", "idempotency-key": "test-" + id };
const ia = await fetch(P + "/sessions/" + id + "/audio", { method: "POST", headers: idemH, body: clip });
const ib = await fetch(P + "/sessions/" + id + "/audio", { method: "POST", headers: idemH, body: clip });
const ibj = await ib.json().catch(() => ({}));
ok(ia.status === 200 && ib.status === 200 && ibj.idempotent === true, "same Idempotency-Key returns the first chunk (" + ia.status + ", " + ib.status + ")");
const st = await (await fetch(P + "/sessions/" + id + "/media", { headers: H })).json();
ok(Array.isArray(st.audio) && st.audio.length >= 3 && st.audio.every((a) => typeof a.url === "string"), "media list returns saved clips (" + (st.audio || []).length + ")");
const v2 = await (await fetch(P + "/sessions/" + id, { headers: H })).json();
ok(v2.active === false && v2.sessionId === id, "still the same ended session");
await new Promise((r) => setTimeout(r, WIN + 500));
const late = await post("/sessions/" + id + "/audio", clip, "audio/webm");
const lb = await late.json().catch(() => ({}));
ok(late.status === 409 && lb.error === "upload_window_closed", "audio after window → 409 upload_window_closed");
process.exit(fails ? 1 : 0);
