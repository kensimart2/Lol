import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const YOI_DIR = path.resolve(process.cwd(), "Yoi");
const YOI_PORT = Number(process.env.YOI_PORT ?? 3000);
const LOG_FILE = "/tmp/yoi-server.log";

function isPortOpen(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, "127.0.0.1");
  });
}

function spawnSupervisor(): void {
  try {
    const out = fs.openSync(LOG_FILE, "a");
    const child = spawn(process.execPath, ["server.ts"], {
      cwd: YOI_DIR,
      env: { ...process.env, PORT: String(YOI_PORT) },
      stdio: ["ignore", out, out],
      detached: true,
    });
    child.unref();
    fs.closeSync(out);
  } catch (err) {
    console.error("[yoi-watchdog] failed to spawn supervisor:", err);
  }
}

async function ensureYoi(): Promise<void> {
  if (!fs.existsSync(path.join(YOI_DIR, "server.ts"))) return;
  if (await isPortOpen(YOI_PORT)) return;
  spawnSupervisor();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    if (await isPortOpen(YOI_PORT)) return;
  }
}

type YoiWatchdog = { started: boolean; checking: boolean };

const globalStore = globalThis as unknown as { __yoiWatchdog?: YoiWatchdog };

export async function startYoiWatchdog(): Promise<void> {
  if (globalStore.__yoiWatchdog?.started) return;
  const state: YoiWatchdog = { started: true, checking: false };
  globalStore.__yoiWatchdog = state;

  await ensureYoi();

  const timer = setInterval(async () => {
    if (state.checking) return;
    state.checking = true;
    try {
      if (!(await isPortOpen(YOI_PORT))) {
        await ensureYoi();
      }
    } catch {
      // ignore; next tick retries
    } finally {
      state.checking = false;
    }
  }, 2000);
  timer.unref?.();
}

void startYoiWatchdog();
