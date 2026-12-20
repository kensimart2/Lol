import { spawn } from "node:child_process";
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
const SPAWN_LOCK_DIR = "/tmp/yoi-supervisor-spawn.lock";
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const CHECK_INTERVAL_MS = 1000;
const HEALTH_TIMEOUT_MS = 1500;
const SPAWN_WAIT_MS = 8000;
const PING_INTERVAL_MS = 20_000;
const IDEAVO_HEARTBEAT_INTERVAL_MS = 25_000;
const BOT_HEAL_COOLDOWN_MS = 20_000;

const state = {
  startedAt: new Date().toISOString(),
  lastHealthOkAt: null,
  lastHealthCheckAt: null,
  lastPingAt: null,
  lastPingStatus: null,
  lastPublicPingStatus: null,
  lastHeartbeatAt: null,
  lastHeartbeatStatus: null,
  lastSpawnAt: null,
  spawnCount: 0,
  lastBotHealAt: null,
  lastError: null,
};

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
  try {
    const stat = fs.statSync(LOG_FILE);
    if (stat.size > MAX_LOG_BYTES) {
      fs.truncateSync(LOG_FILE, 0);
    }
  } catch {
    // file doesn't exist yet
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

function parseEnviron(raw) {
  const env = {};
  for (const entry of raw.split("\0")) {
    const idx = entry.indexOf("=");
    if (idx > 0) env[entry.slice(0, idx)] = entry.slice(idx + 1);
  }
  return env;
}

function readIdeavoSession() {
  if (cachedIdeavoSession && cachedIdeavoSession.token && cachedIdeavoSession.server) {
    return cachedIdeavoSession;
  }
  let token = (process.env.IDEAVO_SERVICE_TOKEN ?? "").trim();
  let server = (process.env.IDEAVO_SERVER_URL ?? "").trim();
  if (!token || !server) {
    try {
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid === process.pid) continue;
        try {
          const env = parseEnviron(fs.readFileSync(`/proc/${pid}/environ`, "utf8"));
          if (env.IDEAVO_SERVICE_TOKEN && env.IDEAVO_SERVER_URL) {
            token = env.IDEAVO_SERVICE_TOKEN.trim();
            server = env.IDEAVO_SERVER_URL.trim();
            break;
          }
        } catch {
          // process gone or not readable
        }
      }
    } catch {
      // ignore
    }
  }
  if (token && server) {
    cachedIdeavoSession = { token, server };
    return cachedIdeavoSession;
  }
  return { token: "", server: "" };
}

function sendIdeavoHeartbeat() {
  const { token, server } = readIdeavoSession();
  if (!token || !server) return;
  let target;
  try {
    target = new URL("/api/sandbox/heartbeat", server);
  } catch {
    return;
  }
  try {
    const body = "{}";
    const req = https.request(
      {
        host: target.hostname,
        port: target.port || 443,
        path: target.pathname,
        method: "POST",
        timeout: 10000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "x-proxy-token": token,
        },
      },
      (res) => {
        res.resume();
        state.lastHeartbeatAt = new Date().toISOString();
        state.lastHeartbeatStatus = res.statusCode ?? 0;
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => {
      state.lastHeartbeatAt = new Date().toISOString();
      state.lastHeartbeatStatus = 0;
    });
    req.end(body);
  } catch {
    // ignore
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

let checking = false;
let healthFailures = 0;
let lastLogCheck = 0;
let lastStatePersist = 0;

async function tick() {
  if (checking) return;
  checking = true;
  try {
    state.lastHealthCheckAt = new Date().toISOString();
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
    const now = Date.now();
    if (now - lastLogCheck > 30_000) {
      lastLogCheck = now;
      rotateLogIfNeeded();
    }
    if (now - lastStatePersist > 5_000) {
      lastStatePersist = now;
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
