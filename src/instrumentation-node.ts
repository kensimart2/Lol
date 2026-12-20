import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WATCHDOG_SCRIPT = path.resolve(process.cwd(), "scripts", "yoi-watchdog.mjs");
const WATCHDOG_PID_FILE = "/tmp/kenv1-watchdog.pid";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function watchdogRunning(): boolean {
  try {
    const pid = Number.parseInt(fs.readFileSync(WATCHDOG_PID_FILE, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
  } catch {
    return false;
  }
}

function spawnWatchdog(): void {
  if (!fs.existsSync(WATCHDOG_SCRIPT)) return;
  if (watchdogRunning()) return;
  try {
    const child = spawn(process.execPath, [WATCHDOG_SCRIPT], {
      cwd: path.resolve(process.cwd(), "Yoi"),
      env: { ...process.env },
      stdio: "ignore",
      detached: true,
    });
    child.unref();
  } catch {
    // systemd unit will restart the watchdog on the next cycle
  }
}

export async function startYoiWatchdog(): Promise<void> {
  spawnWatchdog();
  const timer = setInterval(() => {
    if (!watchdogRunning()) spawnWatchdog();
  }, 5000);
  timer.unref?.();
}
