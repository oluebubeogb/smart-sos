// Smart SOS — minimal SMTP client (net/tls, no extra dependencies).
// Env: SMTP_HOST, SMTP_PORT (587), SMTP_SECURE (true/false), SMTP_USER, SMTP_PASS,
//      SMTP_FROM, SMTP_TLS_REJECT_UNAUTHORIZED (0 to allow self-signed), SMTP_TIMEOUT_MS.
import net from "node:net";
import tls from "node:tls";

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || ""));
const falsy = (v) => /^(0|false|no|off)$/i.test(String(v || ""));

function smtpConfig() {
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  return {
    host,
    port,
    secure: process.env.SMTP_SECURE ? truthy(process.env.SMTP_SECURE) : port === 465,
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    from: process.env.SMTP_FROM || process.env.SMTP_USER || "Smart SOS <no-reply@smartsos.local>",
    rejectUnauthorized: !falsy(process.env.SMTP_TLS_REJECT_UNAUTHORIZED),
    timeoutMs: Number(process.env.SMTP_TIMEOUT_MS || 15000),
  };
}

export function smtpConfigured() {
  return !!process.env.SMTP_HOST;
}

export function smtpHint() {
  if (!process.env.SMTP_HOST) return "SMTP_HOST is not set";
  return "";
}

class SmtpConn {
  constructor(sock, cfg) {
    this.cfg = cfg;
    this.buf = "";
    this.lines = [];
    this.waiters = [];
    this.failed = null;
    this.sock = sock;
    this.attach(sock);
  }
  attach(sock) {
    this.sock = sock;
    sock.setEncoding("utf8");
    sock.setTimeout(this.cfg.timeoutMs, () => this.fail(new Error("SMTP timeout")));
    sock.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, "");
        this.buf = this.buf.slice(i + 1);
        this.onLine(line);
      }
    });
    sock.on("error", (e) => this.fail(e));
    sock.on("close", () => this.fail(new Error("SMTP connection closed")));
  }
  onLine(line) {
    this.lines.push(line);
    const m = /^(\d{3})([ -])(.*)$/.exec(line);
    if (m && m[2] === "-") return; // multiline reply continues
    const lines = this.lines;
    this.lines = [];
    const code = m ? Number(m[1]) : 0;
    const w = this.waiters.shift();
    if (w) w.resolve({ code, lines });
  }
  fail(err) {
    if (this.failed) return;
    this.failed = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }
  read() {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      if (this.lines.length && this.buf.indexOf("\n") < 0) {
        // A complete final line arrived before a reader was waiting.
        const last = this.lines.at(-1) || "";
        const m = /^(\d{3})([ -])/.exec(last);
        if (m && m[2] === " ") {
          const lines = this.lines; this.lines = [];
          this.waiters.pop();
          resolve({ code: Number(m[1]), lines });
        }
      }
    });
  }
  async expect(codes, label) {
    const r = await this.read();
    const list = Array.isArray(codes) ? codes : [codes];
    if (!list.includes(r.code)) {
      throw new Error("SMTP " + label + " failed (" + r.code + "): " + r.lines.join(" ").slice(0, 300));
    }
    return r;
  }
  async cmd(line, codes, label) {
    this.sock.write(line + "\r\n");
    return await this.expect(codes, label || line.split(" ")[0]);
  }
  async startTls() {
    const sock = this.sock;
    sock.removeAllListeners();
    const sec = tls.connect({ socket: sock, servername: this.cfg.host, rejectUnauthorized: this.cfg.rejectUnauthorized });
    await new Promise((resolve, reject) => {
      const onErr = (e) => { sec.removeListener("secureConnect", onOk); reject(e); };
      const onOk = () => { sec.removeListener("error", onErr); resolve(); };
      sec.once("error", onErr);
      sec.once("secureConnect", onOk);
    });
    this.failed = null;
    this.buf = "";
    this.lines = [];
    this.attach(sec);
  }
  close() {
    try { this.sock.removeAllListeners(); this.sock.end(); this.sock.destroy(); } catch {}
  }
}

function addrOf(v) {
  const s = String(v || "").trim();
  const m = /<([^>]+)>/.exec(s);
  return (m ? m[1] : s).trim();
}
function cleanHeader(v) { return String(v || "").replace(/[\r\n]+/g, " ").trim(); }
function b64Wrap(s) { return Buffer.from(String(s), "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n"); }

function buildMessage({ from, to, subject, text }) {
  const domain = addrOf(from).split("@")[1] || "smartsos.local";
  const headers = [
    "From: " + cleanHeader(from),
    "To: " + cleanHeader(to),
    "Subject: " + (/^[\x20-\x7e]*$/.test(subject) ? cleanHeader(subject) : "=?UTF-8?B?" + Buffer.from(subject, "utf8").toString("base64") + "?="),
    "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
    "Message-ID: <" + Date.now() + "." + Math.random().toString(36).slice(2) + "@" + domain + ">",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
  ];
  return headers.join("\r\n") + "\r\n\r\n" + b64Wrap(text).replace(/\r\n$/, "") + "\r\n";
}

export async function sendMail({ to, subject, text }) {
  const cfg = smtpConfig();
  if (!cfg) throw new Error("SMTP is not configured (set SMTP_HOST)");
  const rcpt = addrOf(to);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rcpt)) throw new Error("Invalid recipient email");
  const fromAddr = addrOf(cfg.from);
  const ehloName = "smartsos.local";

  let conn;
  if (cfg.secure) {
    const sock = tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host, rejectUnauthorized: cfg.rejectUnauthorized });
    await new Promise((resolve, reject) => {
      const onErr = (e) => { sock.removeListener("secureConnect", onOk); reject(e); };
      const onOk = () => { sock.removeListener("error", onErr); resolve(); };
      sock.once("error", onErr);
      sock.once("secureConnect", onOk);
    });
    conn = new SmtpConn(sock, cfg);
  } else {
    const sock = net.connect({ host: cfg.host, port: cfg.port });
    await new Promise((resolve, reject) => {
      const onErr = (e) => { sock.removeListener("connect", onOk); reject(e); };
      const onOk = () => { sock.removeListener("error", onErr); resolve(); };
      sock.once("error", onErr);
      sock.once("connect", onOk);
    });
    conn = new SmtpConn(sock, cfg);
  }
  try {
    await conn.expect(220, "greeting");
    let ehlo = await conn.cmd("EHLO " + ehloName, 250, "EHLO");
    let caps = ehlo.lines.join("\n").toUpperCase();
    if (!cfg.secure && /STARTTLS/.test(caps)) {
      await conn.cmd("STARTTLS", 220, "STARTTLS");
      await conn.startTls();
      ehlo = await conn.cmd("EHLO " + ehloName, 250, "EHLO (TLS)");
      caps = ehlo.lines.join("\n").toUpperCase();
    }
    if (cfg.user) {
      if (/AUTH[ =][^\n]*\bPLAIN\b/.test(caps)) {
        await conn.cmd("AUTH PLAIN " + Buffer.from("\0" + cfg.user + "\0" + cfg.pass, "utf8").toString("base64"), 235, "AUTH PLAIN");
      } else {
        await conn.cmd("AUTH LOGIN", 334, "AUTH LOGIN");
        await conn.cmd(Buffer.from(cfg.user, "utf8").toString("base64"), 334, "AUTH user");
        await conn.cmd(Buffer.from(cfg.pass, "utf8").toString("base64"), 235, "AUTH pass");
      }
    }
    await conn.cmd("MAIL FROM:<" + fromAddr + ">", 250, "MAIL FROM");
    await conn.cmd("RCPT TO:<" + rcpt + ">", [250, 251], "RCPT TO");
    await conn.cmd("DATA", 354, "DATA");
    const msg = buildMessage({ from: cfg.from, to: rcpt, subject, text });
    conn.sock.write(msg + ".\r\n");
    await conn.expect(250, "message accept");
    try { await conn.cmd("QUIT", 221, "QUIT"); } catch {}
    return { ok: true };
  } finally {
    conn.close();
  }
}
