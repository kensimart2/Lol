import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const YOI_DIR = path.join(ROOT, "Yoi");
const YOI_PORT = Number(process.env.YOI_PORT ?? 3000);
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT ?? 4000);
const LOG_FILE = "/tmp/yoi-server.log";
const PID_FILE = "/tmp/kenv1-watchdog.pid";
const STATE_FILE = "/tmp/kenv1-watchdog-state.json";
const EVENT_LOG = "/tmp/kenv1-events.log";
const PREVIEW_LOG = "/tmp/kenv1-next.log";
const SPAWN_LOCK_DIR = "/tmp/yoi-supervisor-spawn.lock";
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const CHECK_INTERVAL_MS = 1000;
const HEALTH_TIMEOUT_MS = 1500;
const SPAWN_WAIT_MS = 8000;
const PING_INTERVAL_MS = 20_000;
const IDEAVO_HEARTBEAT_INTERVAL_MS = 15_000;
const BOT_HEAL_COOLDOWN_MS = 20_000;
const PREVIEW_CHECK_INTERVAL_MS = 5_000;
const PREVIEW_SPAWN_GRACE_MS = 90_000;
const PREVIEW_RESTART_COOLDOWN_MS = 120_000;
const PREVIEW_STALE_RESTART_MS = 300_000;
const TOKEN_SCAN_INTERVAL_MS = 60_000;
const BOT_HEARTBEAT_STALE_MS = 90_000;
const BOT_HEARTBEAT_PATH = "/tmp/kenv1-bot-heartbeat";
const PREVIEW_MAX_RSS_KB = 1_500_000;
const PREVIEW_HIGH_MEM_STREAK_LIMIT = 3;

const state = {
  startedAt: new Date().toISOString(),
  lastHealthOkAt: null,
  lastHealthCheckAt: null,
  lastPingAt: null,
  lastPingStatus: null,
  lastPublicPingStatus: null,
  lastHeartbeatAt: null,
  lastHeartbeatStatus: null,
  lastHeartbeatOkAt: null,
  lastHeartbeatError: null,
  heartbeatFailStreak: 0,
  heartbeatTokenExp: null,
  heartbeatTokenPid: null,
  lastSpawnAt: null,
  spawnCount: 0,
  lastBotHealAt: null,
  lastError: null,
  lastTickAt: null,
  lastResumeAt: null,
  lastObservedGapMs: null,
  lastPreviewOkAt: null,
  previewFailStreak: 0,
  previewSpawnCount: 0,
  previewMemoryKb: null,
  lastPreviewSpawnAt: null,
  lastPreviewRestartAt: null,
};

function logEvent(kind, detail = "") {
  const line = `${new Date().toISOString()} ${kind}${detail ? ` ${detail}` : ""}`;
  try {
    fs.appendFileSync(EVENT_LOG, `${line}\n`);
    try {
      const st = fs.statSync(EVENT_LOG);
      if (st.size > 512 * 1024) fs.truncateSync(EVENT_LOG, 0);
    } catch {
      // ignore
    }
  } catch {
    // ignore
  }
  try {
    console.log(`[watchdog] ${line}`);
  } catch {
    // ignore
  }
}


function persistState() {
  try {
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // ignore
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireInstanceLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(PID_FILE, "wx");
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch {
      let existing = 0;
      try {
        existing = Number.parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
      } catch {
        existing = 0;
      }
      if (existing > 0 && existing !== process.pid && isPidAlive(existing)) {
        return false;
      }
      try {
        fs.rmSync(PID_FILE, { force: true });
      } catch {
        // ignore
      }
    }
  }
  return false;
}

function releaseInstanceLock() {
  try {
    const existing = Number.parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
    if (existing === process.pid) fs.rmSync(PID_FILE, { force: true });
  } catch {
    // ignore
  }
}

function isPortOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, "127.0.0.1");
  });
}

function httpJson(port, method, pathname, timeoutMs = HEALTH_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        timeout: timeoutMs,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          let body = null;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (parsed && typeof parsed === "object") body = parsed;
          } catch {
            body = null;
          }
          finish({ status: res.statusCode ?? 0, body });
        });
        res.on("error", () => finish({ status: 0, body: null }));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ status: 0, body: null });
    });
    req.on("error", () => finish({ status: 0, body: null }));
    req.on("close", () => finish({ status: 0, body: null }));
    req.end();
  });
}

async function checkHealth(port = YOI_PORT, timeoutMs = HEALTH_TIMEOUT_MS) {
  const res = await httpJson(port, "GET", "/api/status", timeoutMs);
  return res.status === 200 && res.body !== null;
}

async function getStatus(timeoutMs = HEALTH_TIMEOUT_MS) {
  const res = await httpJson(YOI_PORT, "GET", "/api/status", timeoutMs);
  if (res.status !== 200) return null;
  return res.body;
}

function readProc(pid) {
  try {
    const cmdline = fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .split("\0")
      .filter(Boolean);
    const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    return { cmdline, cwd };
  } catch {
    return null;
  }
}

function findYoiPids() {
  const supervisors = [];
  const bots = [];
  let entries = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return { supervisors, bots };
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid === process.ppid) continue;
    const info = readProc(pid);
    if (!info) continue;
    if (path.resolve(info.cwd) !== YOI_DIR) continue;
    if (info.cmdline.some((arg) => arg === "server.ts" || arg.endsWith("/server.ts"))) {
      supervisors.push(pid);
    } else if (info.cmdline.some((arg) => arg === "bot.py" || arg.endsWith("/bot.py"))) {
      bots.push(pid);
    }
  }
  return { supervisors, bots };
}

async function killPids(pids, graceMs) {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  if (pids.length === 0) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!pids.some((pid) => isPidAlive(pid))) return;
    await sleep(150);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

async function killStaleYoi() {
  const { supervisors, bots } = findYoiPids();
  if (supervisors.length === 0 && bots.length === 0) return;
  await killPids(supervisors, 2000);
  const remaining = findYoiPids();
  await killPids(remaining.bots, 1000);
}

function rotateLogIfNeeded() {
  const targets = [
    [LOG_FILE, MAX_LOG_BYTES],
    ["/tmp/kenv1-watchdog.log", MAX_LOG_BYTES],
    [PREVIEW_LOG, MAX_LOG_BYTES],
    [EVENT_LOG, 512 * 1024],
  ];
  for (const [file, limit] of targets) {
    try {
      const stat = fs.statSync(file);
      if (stat.size > limit) {
        fs.truncateSync(file, 0);
      }
    } catch {
      // file doesn't exist yet
    }
  }
}

function notifySystemd(payload) {
  const socketPath = process.env.NOTIFY_SOCKET;
  if (!socketPath) return;
  const script = [
    "import os, socket, sys",
    "p = os.environ.get('NOTIFY_SOCKET')",
    "if not p: sys.exit(0)",
    "if p.startswith('@'): p = '\\0' + p[1:]",
    "s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)",
    "try:",
    "    s.sendto(sys.argv[1].encode(), p)",
    "except Exception:",
    "    pass",
  ].join("\n");
  try {
    spawnSync("python3", ["-c", script, payload], {
      stdio: "ignore",
      timeout: 3000,
    });
  } catch {
    // ignore
  }
}

function readBotHeartbeatAgeMs() {
  try {
    const stat = fs.statSync(BOT_HEARTBEAT_PATH);
    return Date.now() - stat.mtimeMs;
  } catch {
    return -1;
  }
}

function readProcessRssKb(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const match = raw.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return match ? Number.parseInt(match[1], 10) : 0;
  } catch {
    return 0;
  }
}

function spawnSupervisor() {
  try {
    rotateLogIfNeeded();
    const out = fs.openSync(LOG_FILE, "a");
    const child = spawn(process.execPath, ["server.ts"], {
      cwd: YOI_DIR,
      env: { ...process.env, PORT: String(YOI_PORT), PYTHONUNBUFFERED: "1" },
      stdio: ["ignore", out, out],
      detached: true,
    });
    child.unref();
    fs.closeSync(out);
    state.lastSpawnAt = new Date().toISOString();
    state.spawnCount += 1;
    persistState();
  } catch (err) {
    state.lastError = `spawnSupervisor: ${err instanceof Error ? err.message : String(err)}`;
    persistState();
  }
}

function tryAcquireSpawnLock() {
  try {
    fs.mkdirSync(SPAWN_LOCK_DIR);
    fs.writeFileSync(path.join(SPAWN_LOCK_DIR, "owner"), String(process.pid));
    return true;
  } catch {
    try {
      const age = Date.now() - fs.statSync(SPAWN_LOCK_DIR).mtimeMs;
      if (age > 15000) {
        fs.rmSync(SPAWN_LOCK_DIR, { recursive: true, force: true });
        fs.mkdirSync(SPAWN_LOCK_DIR);
        fs.writeFileSync(path.join(SPAWN_LOCK_DIR, "owner"), String(process.pid));
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }
}

function releaseSpawnLock() {
  try {
    fs.rmSync(SPAWN_LOCK_DIR, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function waitForHealth(deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    await sleep(300);
    if (await checkHealth()) return true;
  }
  return false;
}

async function ensureYoi() {
  if (!fs.existsSync(path.join(YOI_DIR, "server.ts"))) return;
  if (await checkHealth()) return;
  await sleep(200);
  if (await checkHealth()) return;

  if (!tryAcquireSpawnLock()) {
    await waitForHealth(SPAWN_WAIT_MS);
    return;
  }
  try {
    if (await checkHealth()) return;
    await killStaleYoi();
    spawnSupervisor();
    await waitForHealth(SPAWN_WAIT_MS);
  } finally {
    releaseSpawnLock();
  }
}

let botErrorStreak = 0;
let lastBotHealAt = 0;

async function healBotIfNeeded(status) {
  if (!status) return;
  const enabled = status.bot_enabled === true;
  const alive = status.bot_alive === true;
  const botState = typeof status.bot_state === "string" ? status.bot_state : "";
  const lastError = typeof status.last_error === "string" ? status.last_error : "";
  const duplicate = lastError.includes("kode 99") || lastError.includes("instance lain");

  if (!enabled) {
    if (!duplicate || botState !== "error") {
      botErrorStreak = 0;
      return;
    }
    botErrorStreak += 1;
    if (botErrorStreak < 3) return;
    if (Date.now() - lastBotHealAt < BOT_HEAL_COOLDOWN_MS) return;
    botErrorStreak = 0;
    lastBotHealAt = Date.now();
    const { bots } = findYoiPids();
    const keepPid = typeof status.bot_pid === "number" ? status.bot_pid : null;
    await killPids(
      bots.filter((pid) => pid !== keepPid),
      1000,
    );
    await httpJson(YOI_PORT, "POST", "/api/bot/start", 3000);
    state.lastBotHealAt = new Date().toISOString();
    persistState();
    return;
  }

  if (alive || botState === "starting" || botState === "standby") {
    botErrorStreak = 0;
    if (alive && botState === "online") {
      const hbAge = readBotHeartbeatAgeMs();
      const uptime = typeof status.bot_uptime_s === "number" ? status.bot_uptime_s : 0;
      if (hbAge >= BOT_HEARTBEAT_STALE_MS && uptime > 120) {
        if (Date.now() - lastBotHealAt >= BOT_HEAL_COOLDOWN_MS) {
          lastBotHealAt = Date.now();
          logEvent(
            "bot_stale_heartbeat",
            `age=${Math.round(hbAge / 1000)}s uptime=${uptime}s restarting bot`,
          );
          const res = await httpJson(YOI_PORT, "POST", "/api/bot/restart", 3000);
          if (res.status !== 200) {
            await httpJson(YOI_PORT, "POST", "/api/bot/start", 3000);
          }
          state.lastBotHealAt = new Date().toISOString();
          persistState();
        }
      }
    }
    return;
  }

  botErrorStreak += 1;
  if (botErrorStreak < 3) return;
  if (Date.now() - lastBotHealAt < BOT_HEAL_COOLDOWN_MS) return;
  botErrorStreak = 0;
  lastBotHealAt = Date.now();
  if (duplicate) {
    const { bots } = findYoiPids();
    const keepPid = typeof status.bot_pid === "number" ? status.bot_pid : null;
    await killPids(
      bots.filter((pid) => pid !== keepPid),
      1000,
    );
  }
  const res = await httpJson(YOI_PORT, "POST", "/api/bot/restart", 3000);
  if (res.status !== 200) {
    await httpJson(YOI_PORT, "POST", "/api/bot/start", 3000);
  }
  state.lastBotHealAt = new Date().toISOString();
  persistState();
}

function readSandboxId() {
  const fromEnv = (process.env.E2B_SANDBOX_ID ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    return fs.readFileSync("/run/e2b/.E2B_SANDBOX_ID", "utf8").trim();
  } catch {
    return "";
  }
}

let cachedIdeavoSession = null;
let lastTokenScanAt = 0;
let heartbeatInFlight = false;
let heartbeatRetryTimer = null;

function parseEnviron(raw) {
  const env = {};
  for (const entry of raw.split("\0")) {
    const idx = entry.indexOf("=");
    if (idx > 0) env[entry.slice(0, idx)] = entry.slice(idx + 1);
  }
  return env;
}

function decodeTokenExp(token) {
  try {
    const payload = String(token).split(".")[1];
    if (!payload) return 0;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
    return typeof parsed.exp === "number" ? parsed.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function scanIdeavoSession() {
  const nowMs = Date.now();
  let best = null;
  const consider = (pid, token, server) => {
    if (!token || !server) return;
    const exp = decodeTokenExp(token);
    if (exp && exp < nowMs - 30_000) return;
    if (!best || exp > best.exp) {
      best = { token, server, pid, exp };
    }
  };
  consider(
    process.pid,
    (process.env.IDEAVO_SERVICE_TOKEN ?? "").trim(),
    (process.env.IDEAVO_SERVER_URL ?? "").trim(),
  );
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const env = parseEnviron(fs.readFileSync(`/proc/${pid}/environ`, "utf8"));
        if (env.IDEAVO_SERVICE_TOKEN && env.IDEAVO_SERVER_URL) {
          consider(pid, env.IDEAVO_SERVICE_TOKEN.trim(), env.IDEAVO_SERVER_URL.trim());
        }
      } catch {
        // process gone or not readable
      }
    }
  } catch {
    // ignore
  }
  return best;
}

function readIdeavoSession(force = false) {
  const nowMs = Date.now();
  const cachedExp = cachedIdeavoSession ? cachedIdeavoSession.exp || 0 : 0;
  const cachedExpiring = cachedExp !== 0 && cachedExp - nowMs < 10 * 60_000;
  const cacheFresh =
    !force &&
    cachedIdeavoSession &&
    cachedIdeavoSession.token &&
    cachedIdeavoSession.server &&
    !cachedExpiring &&
    nowMs - lastTokenScanAt < TOKEN_SCAN_INTERVAL_MS;
  if (cacheFresh) return cachedIdeavoSession;

  const scanned = scanIdeavoSession();
  lastTokenScanAt = nowMs;
  if (scanned) {
    if (cachedIdeavoSession && cachedIdeavoSession.token !== scanned.token) {
      const expText = scanned.exp ? new Date(scanned.exp).toISOString() : "unknown";
      logEvent("token_refreshed", `pid=${scanned.pid} exp=${expText}`);
    }
    cachedIdeavoSession = scanned;
    return cachedIdeavoSession;
  }
  if (cachedIdeavoSession && cachedIdeavoSession.token && cachedIdeavoSession.server) {
    return cachedIdeavoSession;
  }
  return { token: "", server: "", pid: null, exp: 0 };
}

function sendIdeavoHeartbeat() {
  if (heartbeatInFlight) return;
  const { token, server, pid, exp } = readIdeavoSession(false);
  state.heartbeatTokenExp = exp ? new Date(exp).toISOString() : null;
  state.heartbeatTokenPid = pid ?? null;
  if (!token || !server) {
    state.lastHeartbeatAt = new Date().toISOString();
    state.lastHeartbeatStatus = 0;
    state.heartbeatFailStreak += 1;
    state.lastHeartbeatError = "missing IDEAVO_SERVICE_TOKEN/IDEAVO_SERVER_URL";
    if (state.heartbeatFailStreak === 1 || state.heartbeatFailStreak % 20 === 0) {
      logEvent("heartbeat_failed", `status=0 streak=${state.heartbeatFailStreak} ${state.lastHeartbeatError}`);
    }
    return;
  }
  let target;
  try {
    target = new URL("/api/sandbox/heartbeat", server);
  } catch {
    return;
  }
  const transport = target.protocol === "http:" ? http : https;
  const body = "{}";
  let finished = false;
  const finish = (status, errorText) => {
    if (finished) return;
    finished = true;
    heartbeatInFlight = false;
    state.lastHeartbeatAt = new Date().toISOString();
    state.lastHeartbeatStatus = status;
    if (status === 200) {
      if (state.heartbeatFailStreak > 0) {
        logEvent("heartbeat_recovered", `after=${state.heartbeatFailStreak} failures`);
      }
      state.heartbeatFailStreak = 0;
      state.lastHeartbeatOkAt = state.lastHeartbeatAt;
      state.lastHeartbeatError = null;
      if (heartbeatRetryTimer) {
        clearTimeout(heartbeatRetryTimer);
        heartbeatRetryTimer = null;
      }
    } else {
      state.heartbeatFailStreak += 1;
      state.lastHeartbeatError = errorText || `HTTP ${status}`;
      if (state.heartbeatFailStreak === 1 || state.heartbeatFailStreak === 3 || state.heartbeatFailStreak % 10 === 0) {
        logEvent(
          "heartbeat_failed",
          `status=${status} streak=${state.heartbeatFailStreak} ${state.lastHeartbeatError}`,
        );
      }
      cachedIdeavoSession = null;
      lastTokenScanAt = 0;
      if (!heartbeatRetryTimer && state.heartbeatFailStreak <= 3) {
        heartbeatRetryTimer = setTimeout(() => {
          heartbeatRetryTimer = null;
          sendIdeavoHeartbeat();
        }, 2000);
        heartbeatRetryTimer.unref?.();
      }
    }
  };
  heartbeatInFlight = true;
  try {
    const req = transport.request(
      {
        host: target.hostname,
        port: target.port || (target.protocol === "http:" ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method: "POST",
        timeout: 10_000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "x-proxy-token": token,
          "User-Agent": "kenV1-keepalive",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => {
          if (chunks.length < 4) chunks.push(Buffer.from(chunk));
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").slice(0, 200);
          finish(res.statusCode ?? 0, res.statusCode === 200 ? "" : `HTTP ${res.statusCode} ${text}`);
        });
        res.on("error", (err) => finish(0, `response:${err.message}`));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(0, "timeout");
    });
    req.on("error", (err) => finish(0, err.message));
    req.end(body);
  } catch (err) {
    finish(0, err instanceof Error ? err.message : String(err));
  }
}

function pingLocalPreview() {
  httpJson(PREVIEW_PORT, "GET", "/", 5000).then((res) => {
    state.lastPingAt = new Date().toISOString();
    state.lastPingStatus = res.status;
  });
}

function pingPublicPreview() {
  const sandboxId = readSandboxId();
  if (!sandboxId) return;
  try {
    const req = https.request(
      {
        host: `${PREVIEW_PORT}-${sandboxId}.e2b.app`,
        port: 443,
        path: "/api/status",
        method: "GET",
        timeout: 8000,
        headers: { "User-Agent": "kenV1-keepalive" },
      },
      (res) => {
        res.resume();
        state.lastPublicPingStatus = res.statusCode ?? 0;
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => {
      state.lastPublicPingStatus = 0;
    });
    req.end();
  } catch {
    // ignore
  }
}

function findPreviewPids() {
  const pids = [];
  let entries = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid === process.ppid) continue;
    const info = readProc(pid);
    if (!info) continue;
    let cwd = "";
    try {
      cwd = path.resolve(info.cwd);
    } catch {
      continue;
    }
    if (cwd !== ROOT) continue;
    const argv = info.cmdline;
    const first = path.basename(argv[0] || "");
    const hasNextBin = argv.some(
      (arg) =>
        /node_modules\/\.bin\/next$/.test(arg) ||
        /next\/dist\/bin\/next/.test(arg) ||
        /next\/dist\/server\/lib\/start-server/.test(arg),
    );
    const isNextServer = first.startsWith("next-server");
    const isNextDev =
      hasNextBin ||
      (argv.includes("dev") && (first === "next" || argv.some((arg) => path.basename(arg) === "next")));
    const isBunRunDev = first === "bun" && argv[1] === "run" && argv[2] === "dev";
    if (isNextServer || isNextDev || isBunRunDev) {
      pids.push(pid);
    }
  }
  return pids;
}

function spawnPreview() {
  try {
    const out = fs.openSync(PREVIEW_LOG, "a");
    const child = spawn("bun", ["run", "dev", "--port", String(PREVIEW_PORT)], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PREVIEW_PORT) },
      stdio: ["ignore", out, out],
      detached: true,
    });
    child.unref();
    fs.closeSync(out);
  } catch (err) {
    logEvent("preview_spawn_error", err instanceof Error ? err.message : String(err));
  }
}

let lastResumeGraceUntil = 0;
let previewDownSince = 0;
let lastPreviewCheckAt = 0;
let previewHighMemStreak = 0;

async function checkPreviewHealth() {
  const open = await isPortOpen(PREVIEW_PORT);
  if (open) {
    state.lastPreviewOkAt = new Date().toISOString();
    state.previewFailStreak = 0;
    previewDownSince = 0;
    const pids = findPreviewPids();
    let maxRssKb = 0;
    for (const pid of pids) {
      const rss = readProcessRssKb(pid);
      if (rss > maxRssKb) maxRssKb = rss;
    }
    if (maxRssKb > 0) state.previewMemoryKb = maxRssKb;
    const nowMem = Date.now();
    const lastRestartMsMem = state.lastPreviewRestartAt ? Date.parse(state.lastPreviewRestartAt) : 0;
    if (
      maxRssKb > PREVIEW_MAX_RSS_KB &&
      nowMem > lastResumeGraceUntil &&
      nowMem - lastRestartMsMem >= PREVIEW_RESTART_COOLDOWN_MS
    ) {
      previewHighMemStreak += 1;
      if (previewHighMemStreak >= PREVIEW_HIGH_MEM_STREAK_LIMIT) {
        previewHighMemStreak = 0;
        logEvent(
          "preview_high_memory",
          `rss=${Math.round(maxRssKb / 1024)}MiB restarting pids=${pids.join(",")}`,
        );
        await killPids(pids, 2000);
        spawnPreview();
        state.lastPreviewSpawnAt = new Date().toISOString();
        state.previewSpawnCount += 1;
        state.lastPreviewRestartAt = state.lastPreviewSpawnAt;
      }
    } else {
      previewHighMemStreak = 0;
    }
    return;
  }
  state.previewFailStreak += 1;
  if (!previewDownSince) previewDownSince = Date.now();
  const now = Date.now();
  if (now < lastResumeGraceUntil) return;
  const downFor = now - previewDownSince;
  if (downFor < PREVIEW_SPAWN_GRACE_MS) return;
  const pids = findPreviewPids();
  const lastRestartMs = state.lastPreviewRestartAt ? Date.parse(state.lastPreviewRestartAt) : 0;
  if (now - lastRestartMs < PREVIEW_RESTART_COOLDOWN_MS) return;
  if (pids.length === 0) {
    logEvent("preview_down", `downFor=${Math.round(downFor / 1000)}s spawning next dev`);
    spawnPreview();
    state.lastPreviewSpawnAt = new Date().toISOString();
    state.previewSpawnCount += 1;
    state.lastPreviewRestartAt = state.lastPreviewSpawnAt;
  } else if (downFor >= PREVIEW_STALE_RESTART_MS) {
    logEvent(
      "preview_hung",
      `downFor=${Math.round(downFor / 1000)}s restarting pids=${pids.join(",")}`,
    );
    await killPids(pids, 2000);
    spawnPreview();
    state.lastPreviewSpawnAt = new Date().toISOString();
    state.previewSpawnCount += 1;
    state.lastPreviewRestartAt = state.lastPreviewSpawnAt;
  }
}

let checking = false;
let healthFailures = 0;
let lastLogCheck = 0;
let lastStatePersist = 0;

async function tick() {
  if (checking) return;
  checking = true;
  try {
    const nowMs = Date.now();
    const prevTickMs = state.lastTickAt ? Date.parse(state.lastTickAt) : 0;
    if (prevTickMs && nowMs - prevTickMs > 15_000) {
      const gapMs = nowMs - prevTickMs;
      state.lastObservedGapMs = gapMs;
      state.lastResumeAt = new Date(nowMs).toISOString();
      lastResumeGraceUntil = nowMs + PREVIEW_SPAWN_GRACE_MS;
      logEvent("timer_gap", `gap=${Math.round(gapMs / 1000)}s (sandbox pause/resume or stall)`);
    }
    state.lastTickAt = new Date(nowMs).toISOString();
    state.lastHealthCheckAt = state.lastTickAt;
    if (!(await isPortOpen(YOI_PORT))) {
      healthFailures = 0;
      await ensureYoi();
    } else if (await checkHealth()) {
      healthFailures = 0;
      state.lastHealthOkAt = new Date().toISOString();
      const status = await getStatus();
      await healBotIfNeeded(status);
    } else {
      healthFailures += 1;
      if (healthFailures >= 2) {
        healthFailures = 0;
        await ensureYoi();
      }
    }
    if (nowMs - lastPreviewCheckAt >= PREVIEW_CHECK_INTERVAL_MS) {
      lastPreviewCheckAt = nowMs;
      await checkPreviewHealth();
    }
    if (nowMs - lastLogCheck > 30_000) {
      lastLogCheck = nowMs;
      rotateLogIfNeeded();
    }
    if (nowMs - lastStatePersist > 5_000) {
      lastStatePersist = nowMs;
      persistState();
    }
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
  } finally {
    checking = false;
  }
}

async function main() {
  if (!acquireInstanceLock()) {
    process.exit(0);
  }
  process.on("exit", releaseInstanceLock);
  process.on("uncaughtException", (err) => {
    state.lastError = `uncaughtException: ${err instanceof Error ? err.message : String(err)}`;
    persistState();
  });
  process.on("unhandledRejection", (reason) => {
    state.lastError = `unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`;
    persistState();
  });

  logEvent("watchdog_start", `pid=${process.pid}`);
  notifySystemd("READY=1");
  setInterval(() => {
    notifySystemd("WATCHDOG=1");
  }, 15_000);
  persistState();
  await ensureYoi();

  setInterval(() => {
    void tick();
  }, CHECK_INTERVAL_MS);

  setInterval(() => {
    pingLocalPreview();
    pingPublicPreview();
  }, PING_INTERVAL_MS);
  pingLocalPreview();
  pingPublicPreview();

  setInterval(() => {
    sendIdeavoHeartbeat();
  }, IDEAVO_HEARTBEAT_INTERVAL_MS);
  sendIdeavoHeartbeat();
}

void main();
