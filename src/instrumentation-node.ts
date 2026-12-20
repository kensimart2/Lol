import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";

const YOI_DIR = path.resolve(process.cwd(), "Yoi");
const YOI_PORT = Number(process.env.YOI_PORT ?? 3000);
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT ?? 4000);
const LOG_FILE = "/tmp/yoi-server.log";
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const CHECK_INTERVAL_MS = 1000;
const HEALTH_TIMEOUT_MS = 1500;
const SPAWN_WAIT_MS = 8000;
const SELF_PING_INTERVAL_MS = 60_000;
const BOT_HEAL_COOLDOWN_MS = 20_000;

function isPortOpen(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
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

function httpJson(
  port: number,
  method: "GET" | "POST",
  pathname: string,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: number; body: Record<string, unknown> | null }) => {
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
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          let body: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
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

async function checkHealth(port: number, timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
  const res = await httpJson(port, "GET", "/api/status", timeoutMs);
  return res.status === 200 && res.body !== null;
}

async function getStatus(timeoutMs = HEALTH_TIMEOUT_MS): Promise<Record<string, unknown> | null> {
  const res = await httpJson(YOI_PORT, "GET", "/api/status", timeoutMs);
  if (res.status !== 200) return null;
  return res.body;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readProc(pid: number): { cmdline: string[]; cwd: string } | null {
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

function findYoiPids(): { supervisors: number[]; bots: number[] } {
  const supervisors: number[] = [];
  const bots: number[] = [];
  let entries: string[] = [];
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

async function killPids(pids: number[], graceMs: number): Promise<void> {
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
    const alive = pids.some((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (!alive) return;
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

async function killStaleYoi(): Promise<void> {
  const { supervisors, bots } = findYoiPids();
  if (supervisors.length === 0 && bots.length === 0) return;
  await killPids(supervisors, 2000);
  const remaining = findYoiPids();
  await killPids(remaining.bots, 1000);
}

function rotateLogIfNeeded(): void {
  try {
    const stat = fs.statSync(LOG_FILE);
    if (stat.size > MAX_LOG_BYTES) {
      fs.truncateSync(LOG_FILE, 0);
    }
  } catch {
    // file doesn't exist yet
  }
}

function spawnSupervisor(): void {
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
  } catch (err) {
    console.error("[yoi-watchdog] failed to spawn supervisor:", err);
  }
}

const LOCK_DIR = "/tmp/yoi-supervisor-spawn.lock";

function tryAcquireSpawnLock(): boolean {
  try {
    fs.mkdirSync(LOCK_DIR);
    fs.writeFileSync(path.join(LOCK_DIR, "owner"), String(process.pid));
    return true;
  } catch {
    try {
      const age = Date.now() - fs.statSync(LOCK_DIR).mtimeMs;
      if (age > 15000) {
        fs.rmSync(LOCK_DIR, { recursive: true, force: true });
        fs.mkdirSync(LOCK_DIR);
        fs.writeFileSync(path.join(LOCK_DIR, "owner"), String(process.pid));
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }
}

function releaseSpawnLock(): void {
  try {
    fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

async function waitForHealth(deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    await sleep(300);
    if (await checkHealth(YOI_PORT)) return true;
  }
  return false;
}

async function ensureYoi(): Promise<void> {
  if (!fs.existsSync(path.join(YOI_DIR, "server.ts"))) return;
  if (await checkHealth(YOI_PORT)) return;
  await sleep(200);
  if (await checkHealth(YOI_PORT)) return;

  if (!tryAcquireSpawnLock()) {
    await waitForHealth(SPAWN_WAIT_MS);
    return;
  }
  try {
    if (await checkHealth(YOI_PORT)) return;
    await killStaleYoi();
    spawnSupervisor();
    await waitForHealth(SPAWN_WAIT_MS);
  } finally {
    releaseSpawnLock();
  }
}

type YoiWatchdog = {
  started: boolean;
  checking: boolean;
  lastBotHealAt: number;
  botErrorStreak: number;
};

const globalStore = globalThis as unknown as { __yoiWatchdog?: YoiWatchdog };

async function healBotIfNeeded(state: YoiWatchdog): Promise<void> {
  const status = await getStatus();
  if (!status) return;

  const enabled = status.bot_enabled === true;
  const alive = status.bot_alive === true;
  const botState = typeof status.bot_state === "string" ? status.bot_state : "";
  const lastError = typeof status.last_error === "string" ? status.last_error : "";

  if (!enabled) {
    const duplicateError = lastError.includes("kode 99") || lastError.includes("instance lain");
    if (!duplicateError || botState !== "error") {
      state.botErrorStreak = 0;
      return;
    }
    state.botErrorStreak += 1;
    if (state.botErrorStreak < 3) return;
    if (Date.now() - state.lastBotHealAt < BOT_HEAL_COOLDOWN_MS) return;
    state.botErrorStreak = 0;
    state.lastBotHealAt = Date.now();

    const { bots } = findYoiPids();
    const keepPid = typeof status.bot_pid === "number" ? status.bot_pid : null;
    await killPids(
      bots.filter((pid) => pid !== keepPid),
      1000,
    );
    await httpJson(YOI_PORT, "POST", "/api/bot/start", 3000);
    return;
  }

  if (alive) {
    state.botErrorStreak = 0;
    return;
  }
  if (botState === "starting" || botState === "standby") {
    state.botErrorStreak = 0;
    return;
  }

  state.botErrorStreak += 1;
  if (state.botErrorStreak < 3) return;
  if (Date.now() - state.lastBotHealAt < BOT_HEAL_COOLDOWN_MS) return;

  state.botErrorStreak = 0;
  state.lastBotHealAt = Date.now();

  if (lastError.includes("kode 99") || lastError.includes("instance lain")) {
    const { bots } = findYoiPids();
    const keepPid = typeof status.bot_pid === "number" ? status.bot_pid : null;
    const stale = bots.filter((pid) => pid !== keepPid);
    await killPids(stale, 1000);
  }

  const res = await httpJson(YOI_PORT, "POST", "/api/bot/restart", 3000);
  if (res.status !== 200) {
    await httpJson(YOI_PORT, "POST", "/api/bot/start", 3000);
  }
}

function selfPing(): void {
  httpJson(PREVIEW_PORT, "GET", "/", 5000);

  const sandboxId = (process.env.E2B_SANDBOX_ID ?? "").trim();
  if (!sandboxId) return;
  const host = `${PREVIEW_PORT}-${sandboxId}.e2b.app`;
  const req = https.request(
    {
      host,
      port: 443,
      path: "/api/status",
      method: "GET",
      timeout: 8000,
      headers: { "User-Agent": "kenV1-keepalive" },
    },
    (res) => {
      res.resume();
    },
  );
  req.on("timeout", () => req.destroy());
  req.on("error", () => {
    // ignore: preview host may be unavailable
  });
  req.end();
}

export async function startYoiWatchdog(): Promise<void> {
  if (globalStore.__yoiWatchdog?.started) return;
  const state: YoiWatchdog = {
    started: true,
    checking: false,
    lastBotHealAt: 0,
    botErrorStreak: 0,
  };
  globalStore.__yoiWatchdog = state;

  await ensureYoi();

  let healthFailures = 0;
  const timer = setInterval(async () => {
    if (state.checking) return;
    state.checking = true;
    try {
      if (!(await isPortOpen(YOI_PORT))) {
        healthFailures = 0;
        await ensureYoi();
      } else if (await checkHealth(YOI_PORT)) {
        healthFailures = 0;
        await healBotIfNeeded(state);
        rotateLogIfNeeded();
      } else {
        healthFailures += 1;
        if (healthFailures >= 2) {
          healthFailures = 0;
          await ensureYoi();
        }
      }
    } catch {
      // ignore; next tick retries
    } finally {
      state.checking = false;
    }
  }, CHECK_INTERVAL_MS);
  timer.unref?.();

  const pingTimer = setInterval(() => {
    selfPing();
  }, SELF_PING_INTERVAL_MS);
  pingTimer.unref?.();
}

void startYoiWatchdog();
