# Environment Configuration

## Runtime Environment
- **Sandbox**: This application runs in an E2B sandbox environment
- **Preview Access**: The application preview is accessible to users via an E2B-exposed URL embedded within an iframe.

## Development Server
- **Port**: The development server runs on port 4000
- **Default State**: The dev server is already running
- **Important**: Do NOT start the dev server unless explicitly requested by the user
- **If Starting**: When starting a dev server:
  1. First kill any existing process on port 4000
  2. Then start the new server instance using `bun run dev --port 4000`

## Memory Safety
- **Sandbox memory watchdog**: The sandbox may terminate processes automatically when available memory becomes critically low. This is infrastructure-controlled behavior and is unrelated to the code being modified.
- **Process termination**: A development server or other high-memory process may disappear unexpectedly if the memory watchdog intervenes.
- **Diagnostics**: The agent does not have access to the infrastructure-level watchdog's privileged state or logs. Do not attempt to access, modify, restart, disable, or otherwise interact with the watchdog.
- **No auto-restart**: If a development server is no longer running, do NOT restart it yourself.
- **If the dev server stops unexpectedly**: Stop all live checks and ask the user to restart it. Do not attempt to restart it yourself.


## Package Management
- **Package Manager**: Use `bun` for all package management operations
- **Installation**: `bun install`
- **Running Scripts**: `bun run <script-name>`

## Quality Checks
- **Type Checking**: After completing tasks, run `bun run typecheck` to verify type safety
- **Build Command**: Do NOT run the build command unless the user explicitly requests it
- **Default Verification**: Use typecheck as the standard post-completion verification step

<!-- BEGIN:nextjs-agent-rules -->
 
# This is NOT the Next.js you know
 
This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.
 
This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.
 
<!-- END:nextjs-agent-rules -->

## Yoi bot (kenV1) runtime
- Source: `Yoi/` (cloned from github.com/kensimart2/Yoi), `.env` in `Yoi/` holds `DISCORD_TOKEN`.
- `scripts/yoi-watchdog.mjs` is the real supervisor: 1s health checks on port 3000, auto-restarts the Yoi supervisor (`Yoi/server.ts`) and bot, cleans orphan/duplicate bot processes, truncates `/tmp/yoi-server.log` at 2MB, and pings the preview.
- It runs as systemd service `kenv1-watchdog.service` (enabled, `Restart=always`), independent of `next dev`, so dev-server restarts or sandbox resume don't kill it.
- To stop the sandbox from being paused while idle, the watchdog POSTs `{IDEAVO_SERVER_URL}/api/sandbox/heartbeat` every 15s with `x-proxy-token: IDEAVO_SERVICE_TOKEN`. It rescans `/proc/*/environ` for the newest unexpired JWT (never caches an expired/rotated token), retries with a fresh token on failure, and logs failures. State is in `/tmp/kenv1-watchdog-state.json` (`heartbeatTokenExp`, `heartbeatFailStreak`, `lastObservedGapMs`, etc.); lifecycle events and pause/resume `timer_gap` entries are appended to `/tmp/kenv1-events.log`.
- The watchdog also watches the preview port 4000 (`previewFailStreak`, `lastPreviewOkAt`): if the dev server is gone for >90s (skipped during the 90s grace after a resume gap) it spawns `bun run dev --port 4000` detached to `/tmp/kenv1-next.log`; a hung dev server is restarted after 5 min.
- `Yoi/bot.py` has a gateway guard: if the Discord gateway stays disconnected >120s (or never becomes ready within 180s), the bot exits so the supervisor restarts it with a fresh login. `_reply_anim` falls back to `channel.send` when `message.reply` is rejected.
- `src/instrumentation.ts` + `src/instrumentation-node.ts` only ensure the watchdog process is running (spawn if `/tmp/kenv1-watchdog.pid` is dead) when the Next dev server starts.
- `next.config.ts` rewrites all non-Next paths to `127.0.0.1:3000` so the bot web console is served through the preview on port 4000.
- Manual controls: `POST /api/bot/start|stop|restart`, `POST /api/bot/token` on port 3000 (or via preview `/api/...`); `sudo systemctl restart kenv1-watchdog` to restart the watchdog.
