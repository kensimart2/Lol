import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const YOI_DIR = path.resolve(process.cwd(), "Yoi");
const YOI_PORT = Number(process.env.YOI_PORT ?? 3000);
const LOG_FILE = "/tmp/yoi-server.log";
const CHECK_INTERVAL_MS = 1000;
const HEALTH_TIMEOUT_MS = 1500;
const SPAWN_WAIT_MS = 8000;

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

function checkHealth(port: number, timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/status", timeout: timeoutMs },
      (res) => {
        res.resume();
        finish(res.statusCode === 200);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
  });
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

async function killStaleYoi(): Promise<void> {
  const { supervisors, bots } = findYoiPids();
  if (supervisors.length === 0 && bots.length === 0) return;

  for (const pid of supervisors) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  if (supervisors.length > 0) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const alive = findYoiPids().supervisors.length > 0;
      if (!alive) break;
      await sleep(150);
    }
    for (const pid of findYoiPids().supervisors) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  const remaining = findYoiPids();
  for (const pid of remaining.bots) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
  if (remaining.bots.length > 0) {
    await sleep(1000);
    for (const pid of findYoiPids().bots) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

function spawnSupervisor(): void {
  try {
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

type YoiWatchdog = { started: boolean; checking: boolean };

const globalStore = globalThis as unknown as { __yoiWatchdog?: YoiWatchdog };

export async function startYoiWatchdog(): Promise<void> {
  if (globalStore.__yoiWatchdog?.started) return;
  const state: YoiWatchdog = { started: true, checking: false };
  globalStore.__yoiWatchdog = state;

  await ensureYoi();

  let failures = 0;
  const timer = setInterval(async () => {
    if (state.checking) return;
    state.checking = true;
    try {
      if (!(await isPortOpen(YOI_PORT))) {
        failures = 0;
        await ensureYoi();
      } else if (await checkHealth(YOI_PORT)) {
        failures = 0;
      } else {
        failures += 1;
        if (failures >= 2) {
          failures = 0;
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
}

void startYoiWatchdog();
