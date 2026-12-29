# AGENTS.md

Fork workflow for `pkradioman/9router`. Read `CLAUDE.md` first for architecture and
`open-sse/AGENTS.md` before touching the router engine. This file covers what is
specific to this fork, how it is built, and how upstream is merged.

Last updated: 2026-12-11

## Local copy

- Repo root: `D:\Repos\ai\tools\gateway\9router` (the session cwd may be a scratch folder; open this path).
- Installed app: `%LOCALAPPDATA%\Programs\9Router`; data: `%APPDATA%\9router`.

## Remotes and branches

| Remote | Repo | Role |
|---|---|---|
| `origin` | `pkradioman/9router` | fork, default branch `fork/main` |
| `upstream` | `decolua/9router` | source of truth for upstream code |

| Branch | Role | Rules |
|---|---|---|
| `master` | mirror of `upstream/master` | fast-forward only, no fork commits, not built |
| `fork/main` | shipped code | long-lived, what gets built and installed |
| `fork/<topic>` | one change | branch from `fork/main`, merge back |

`fix/provider-thinking-format` is the pre-`fork/main` history; it is frozen, do not
build from it.

## Upstream sync

```bash
git fetch upstream --tags
git checkout master && git merge --ff-only upstream/master
git checkout fork/main && git merge --no-ff upstream/master
```

- Merge, never rebase published commits. Merge at upstream **release tags**, not per commit.
- Tag before and after: `pre-upstream-merge-<oldver>`, `fork-v<newver>`.
- Known conflict: `package.json`. Resolution is always the same —
  version = fork build number, deps = upstream except `electron`/`electron-builder`,
  scripts = union of both (keep `desktop:*`, `repair:usage-costs`), overrides = union.
- The v0.6.1 merge also conflicted in (resolution in parentheses):
  `open-sse/providers/pricing.js` (keep the fork component breakdown + `reasoning_separate`
  gate, fold in upstream rate tiers), `src/lib/db/repos/pricingRepo.js` (fork identity chain
  first, then upstream models.dev catalog sync), `open-sse/executors/{index,default}.js`
  (keep vibe-cli beside upstream mistral; inject → strip → finalizeClaudeRequest),
  `open-sse/providers/registry/index.js` (vibe-cli keeps its slot, renumber upstream
  additions), connection/pricing modals (fork cloudflare `gatewayId` + upstream azurePool),
  `src/app/layout.js` (union imports). Check `git status` for the real set every merge.
- The v0.6.5 merge conflicted in 16 files; the choices that are easy to get wrong:
  `src/app/layout.js` (take upstream's subset icon font, **never** `DeferredGoogleAnalytics`; then run
  `npm run icons:subset` so the fork's own icons are in the font), `src/sse/handlers/chat.js`
  (upstream's combo/compact flow, with `serviceTier` and `stripServiceTierMarker` threaded through
  `handleSingleModelChat`), usage table helpers now live in `src/shared/utils/usageGrouping.js`
  (stored component costs go there), `streamHandler.js` (`handleUpstreamClose` must also call
  `onFinish`), `serviceTier`/`saver` in `readNonStreamingResponse` and `readForcedSSE`, and
  `open-sse/executors/mistral.js` stays deleted (it labelled API calls `call_source: vibe_code`).
  `tests/unit/fork-merge-guards.test.js` covers part of this.
- After a merge the current-tree copies of the five heavily edited files must be
  spot-checked: `open-sse/providers/pricing.js`, `src/lib/db/repos/usageRepo.js`,
  `open-sse/utils/stream.js`, `open-sse/utils/streamHandler.js`, `open-sse/handlers/chatCore.js`.
  Also confirm `src/app/api/version/route.js` still reports `hasUpdate:false`.
  Everything else in the fork is additive files + thin hooks.

## Versioning

- `package.json` version is monotonic and ahead of upstream: `0.5.124`, `0.5.125`, …
- Bump the patch version once per task, as step 0 of the build: an installed build without a
  matching `fork-v<version>` tag is a bug in the workflow, not a shortcut.
- On collision with a future upstream release: `max(upstream, fork + 1)` after merging.
- Tag every installed build `fork-v<version>`. Rollback = checkout tag → rebuild → install.
- `electron-builder` artifacts: `dist-electron/9Router-<version>-setup.exe`, `-portable.exe`.

## Build → staging → install

**Done means verified on staging and installed after the owner's confirmation.** No
feature/fix task is complete until the build has run on staging, every staging check passed,
and the owner approved the production install.

- Builds are pre-approved: build on the sandbox whenever you need to verify something,
  without asking. Production is never restarted, installed, or terminated during
  development — verify on staging instead.
- The production install happens only after the owner confirms the staging build; announce
  the restart at that point.
- Each task gets its own version bump, so every review build has a distinct
  `fork-v<version>` tag and `/api/version` matches what is on screen.

Run from the repo root. The Linux sandbox `rerun-build` (boxd) is the build host; Windows
packaging and installation happen locally.

```bash
# 0. bump the version first, so artifact / install / /api/version / tag all agree
npm version patch --no-git-tag-version
git commit -am "chore(release): v<version>"

# 1. push the exact commit first
git push origin fork/main

# 2. build on the sandbox (npm ci is required when deps/lock change)
boxd machine start rerun-build
boxd machine exec rerun-build --timeout 3000 -- bash -lc '
  cd ~/9router &&
  git fetch -q && git reset -q --hard origin/fork/main &&
  rm -rf desktop-dist desktop-app .next &&
  npm ci --no-audit --no-fund 2>&1 | tail -2 &&
  NEXT_DIST_DIR=desktop-dist NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192 npm run build 2>&1 | tail -5 &&
  node scripts/desktop-prepare.mjs 2>&1 | tail -1 &&
  cd desktop-app && tar czf /tmp/desktop-app.tgz . && sha256sum /tmp/desktop-app.tgz'
boxd machine stop rerun-build

# 3. copy back, verify sha256, extract (desktop-app/ is gitignored)
cmd /c 'boxd machine cp rerun-build:/tmp/desktop-app.tgz - > desktop-app.tgz'
tar -xzf desktop-app.tgz -C desktop-app

# 4. package on Windows
npm run desktop:pack:win

# 5. install (silent) + relaunch + verify — never call the setup .exe by hand
npm run desktop:install:check   # preflight: artifact, no stray wizard, installed version
npm run desktop:install:win     # install, verify install dir mtime, relaunch, /api/version + health
```

Rules:
- Never edit `%LOCALAPPDATA%\Programs\9Router` or its `app.asar`/runtime. Fix the repo,
  rebuild, reinstall.
- Production has live clients: never install, restart, or terminate it while developing.
  Every build is exercised on the staging instance first, and the production install waits
  for the owner's explicit go-ahead (see Staging → production).
- `desktop-app/` and `desktop-dist/` are build outputs; never commit them.
- If `desktop:pack:win` fails with `EBUSY ... default_app.asar` inside the repo (a workspace
  watcher holds the extracted Electron files; even a fresh `dist-electron-*` dir reproduces
  it), package outside the repo instead:
  `npx electron-builder --win nsis portable --config electron-builder.yml -c.win.signAndEditExecutable=true -c.directories.output=%LOCALAPPDATA%\Temp\9r-pack-<version>`,
  then copy `9Router-<version>-setup.exe`, its `.blockmap`, the portable exe and `latest.yml`
  into `dist-electron/` so the install scripts find them.
- **Only `npm run desktop:install:win` installs production.** It spawns the NSIS setup with
  argv `["/S"]` directly (no shell), so MSYS cannot rewrite the flag into a path. If invoked
  from Git Bash by hand, `/S` becomes a path, NSIS opens the assisted wizard, and that wizard
  closes the running app on start — production goes down before anything is installed. That
  happened twice; do not reintroduce a raw `setup.exe /S` step. The script also fails if a
  setup process is already running, if the installed `package.json` version did not change,
  or if `/api/version` does not report the new version. (It does not use file mtime:
  electron-builder stamps installed files with the archive's timestamps, so a good install
  leaves `9Router.exe` mtime at build time.)

### Linux AppImage (`ubuntu-dell`)

The box has no installer; the AppImage is the app. Build it on the sandbox (Windows cannot
target Linux), copy it back **before** stopping the VM, and verify sha256:

```bash
boxd machine start rerun-build
boxd machine exec rerun-build --timeout 3000 -- bash -lc '
  cd ~/9router && git fetch -q && git reset -q --hard origin/fork/main &&
  rm -rf desktop-dist desktop-app .next dist-electron &&
  npm ci --no-audit --no-fund 2>&1 | tail -2 &&
  NEXT_DIST_DIR=desktop-dist NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192 npm run build 2>&1 | tail -5 &&
  node scripts/desktop-prepare.mjs 2>&1 | tail -1 &&
  npx electron-builder --linux AppImage --x64 --config electron-builder.yml 2>&1 | tail -8 &&
  sha256sum dist-electron/*.AppImage'
boxd machine cp rerun-build:/home/boxd/9router/dist-electron/9Router-<ver>-x86_64.AppImage ./9Router-<ver>-x86_64.AppImage
boxd machine stop rerun-build
```

Host alias is `radioman@ubuntu-dell.local` (the known_hosts entry is `.local`, not
`ubuntu-dell`). Stage a per-version dir and repoint the desktop entry (data dir
`~/.local/share/9router-linux-desktop`):

```bash
V=<ver>; F=9Router-$V-x86_64.AppImage
scp $F radioman@ubuntu-dell.local:~/.local/opt/9router-$V/9Router.AppImage
ssh radioman@ubuntu-dell.local "
  chmod +x ~/.local/opt/9router-$V/9Router.AppImage &&
  cp ~/.local/opt/9router-<prev>/icon.png ~/.local/opt/9router-$V/icon.png &&
  sed -i 's#/opt/9router-[0-9.]*#/opt/9router-$V#g' ~/.local/share/applications/9router-linux.desktop"
```

- scp straight into the version dir: `/tmp` is tmpfs and a staged file has disappeared
  before the next command ran.
- Keep `/opt/` in the sed pattern. `s#9router-[0-9.]*#…#g` also matches the zero digits in
  `9router-linux-desktop` and silently renames the DATA_DIR — the app then boots with an
  empty database.

Restart: Electron holds a single-instance lock, so stop the old build first, then relaunch
inside the GNOME/Wayland session. Pass that session's env (read it from
`/proc/<pid>/environ` of the running instance) and detach stdio, or the ssh channel hangs
on the launched app's inherited pipes:

```bash
ssh radioman@ubuntu-dell.local 'kill -TERM <old-pid>; sleep 3; ss -ltn | grep 20128 || echo free'
ssh radioman@ubuntu-dell.local 'env DATA_DIR=/home/radioman/.local/share/9router-linux-desktop \
  DISPLAY=:0 WAYLAND_DISPLAY=wayland-0 XDG_RUNTIME_DIR=/run/user/1000 \
  DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus XDG_SESSION_TYPE=wayland \
  setsid -f ~/.local/opt/9router-<ver>/9Router.AppImage </dev/null >/dev/null 2>&1'
```

Run the AppImage directly with an explicit `DATA_DIR` instead of `gtk-launch`: gtk-launch
once ignored an edited Exec and started the app with the old broken data dir. Do not kill by
`pkill -f <pattern>` over ssh — the remote `bash -c` command line contains the pattern and
`pkill` kills its own shell (exit 255) before doing the work; kill the listening PID instead.

Verify: `/api/version` + `/api/health` on 20128, `~/.config/9router/desktop/desktop.log`
shows `route cache cleared for new build …` / `healthy` / `tray ready`, and one real
`nexus/auto` request writes a priced `usageHistory` row (key read from
`~/.local/share/9router-linux-desktop/db/data.sqlite`, never printed). Keep the previous
version dir for rollback.

Never launch it over an ssh channel without the `</dev/null >/dev/null 2>&1` redirects: when
that channel closes, the app's console writes hit a broken pipe, it wedges on repeated
`uncaughtException Error: write EPIPE`, and 20128 accepts connections but never answers.
Recovery is kill the AppImage main **and** its `next-server` child (`ss -ltnp | grep 20128`
shows the pid; killing only the main leaves the server holding the port), then relaunch
with stdio detached.

## Staging → production

| | Production | Staging |
|---|---|---|
| Bind | `0.0.0.0:20128` (Electron tray app) | `127.0.0.1:20129` (`node custom-server.js`) |
| Data | `%APPDATA%\9router` | `%APPDATA%\9router-staging` |
| Build | installed `resources\app\runtime` | extracted `desktop-app/runtime` from `desktop-app.tgz` |

Seed or refresh staging data (consistent snapshot; safe while production runs):

```bash
node -e "const {DatabaseSync}=require('node:sqlite'),p=require('path');const s=p.join(process.env.APPDATA,'9router','db','data.sqlite'),d=p.join(process.env.APPDATA,'9router-staging','db','data.sqlite').split(p.sep).join('/');const db=new DatabaseSync(s);db.exec(\`VACUUM INTO '\${d}'\`);db.close()"
```

Start / stop staging (from the extracted build, after `npm run desktop:pack:win` or straight
after unpacking `desktop-app.tgz`):

```bash
cd desktop-app/runtime
PORT=20129 HOSTNAME=127.0.0.1 DATA_DIR="$APPDATA\\9router-staging" \
  nohup node custom-server.js > "$APPDATA/9router-staging/staging.log" 2>&1 &
```

Staging lifecycle rules:

- Staging is a **transient verification instance**, not a service. Start it for the checks,
  stop it when the task is promoted or abandoned. Never leave it running "for review" —
  production 0.6.2 serves review traffic, and an idle staging holds ~200 MB plus whatever
  its ACP child grew to.
- Stop it by the listening PID, and verify the port went free:

  ```bash
  netstat -ano | grep -E ':20129\s'          # take the PID column
  taskkill //PID <pid> //F                   # double slashes: MSYS path mangling
  netstat -ano | grep -E ':20129\s' || echo "port 20129 free"
  ```

- Killing the node process also stops its `vibe-acp` child (it is a direct child; no orphan
  is left after a clean kill). Do not kill `vibe-acp`/`python` processes whose parent is
  `9Router.exe` (PID check first) — that is production and it idle-stops on its own.
- Stop staging before `rm -rf desktop-app` — the running process holds files in that tree
  (`Device or resource busy`).
- The Definition of done includes "staging stopped": a finished task leaves 20128 up and
  20129 free.

The staging checks before asking for the production install:

- unit tests for the change (plus the `tests/` subset touched by the change)
- `/api/health` and `/api/version` on 20129
- the changed feature exercised end-to-end on staging (dashboard on 20129, or the local CLI
  token header `x-9r-cli-token` derived from `%APPDATA%\9router-staging`)
- one real routed request writes a `usageHistory` row with cost
- all staging writes stay inside `%APPDATA%\9router-staging` (production DB untouched)

Promotion: report the staging evidence, wait for the owner's confirmation, then install
production (announce the restart), tag `fork-v<version>`, and update Current state. Rollback
is still the previous `fork-v<version>` tag + rebuild + install.

## Definition of done

A task is finished only when all of these are true:

- [ ] source change committed and pushed to `origin/fork/main`
- [ ] sandbox build succeeded and the sha256 of `desktop-app.tgz` was verified after copy
- [ ] staging instance (20129, separate data dir) passed every check above
- [ ] owner confirmed the promotion
- [ ] `npm run desktop:install:win` installed `dist-electron/9Router-<version>-setup.exe` and verified it
- [ ] app relaunched and every row of the verification table below passes
- [ ] staging instance stopped (20129 free, production untouched)
- [ ] pre-install DB backup and the copied `desktop-app.tgz` deleted once every production check
      passed (they pile up at ~100 MB each and the backup holds credentials); keep the backup
      only while a check still fails
- [ ] closing sweep before reporting done: every dev/test process this task started is stopped
      (20127/20129 free), the sandbox VM is stopped unless a run still needs it, any agent-run
      output is exported (patch + notes) into a kept location or deleted if worthless, and
      `git status` is clean — build leftovers that cannot be deleted (locked handles) go to
      `.git/info/exclude` and are reported, never left as untracked
- [ ] version tagged `fork-v<version>` + pushed
- [ ] `AGENTS.md` → Current state reflects the new version and what is still pending

## Verification after an install

| Check | Expected |
|---|---|
| `GET /api/health` | `{"ok":true}` |
| `GET /api/version` | installed version |
| served page chunk | matches the installed build (see route-cache below) |
| one real request | `usageHistory` row written, cost components sum to total |
| `%APPDATA%\9router\desktop\desktop.log` | `healthy`, no `route cache check failed` |

`/api/token-saver/stats` and `/api/usage/stats` need the local CLI token header
(`x-9r-cli-token`; derivation in `src/dashboardGuard.js`, salt `9r-cli-auth`) when called
outside the dashboard.

## Runtime paths and state

| Path | Contents |
|---|---|
| `%APPDATA%\9router\db\data.sqlite` | connections, nodes, keys, `usageHistory`, `usageDaily`, kv |
| `%APPDATA%\9router\desktop\` | Electron userData, `desktop.log`, `route-cache-build-id` |
| `%LOCALAPPDATA%\Programs\9Router\` | installed app; `resources\app\runtime` = Next standalone |
| `%LOCALAPPDATA%\Programs\9Router\resources\app\runtime\desktop-dist\server\route-cache` | Next prerender cache (see below) |

- Take a DB backup before any backfill: `scripts/repair-usage-costs.mjs` also does this
  automatically (`data.sqlite.bak-<stamp>`).
- DB driver falls back `better-sqlite3 → node:sqlite → sql.js`; the packaged runtime
  normally logs `better-sqlite3 unavailable` and uses `node:sqlite`. That is expected.
- `npm install` may block `better-sqlite3`/`electron-winstaller` install scripts; approvals
  are pinned in `package.json` → `allowScripts`. Re-approve and `npm rebuild better-sqlite3`
  if the native binding is needed.

## Route-cache invariant (do not remove)

Next writes prerendered HTML/RSC into the install dir and that cache survives upgrades.
Stale entries reference the previous build's chunks, so the dashboard then runs the old UI
and shows the old version while `/api/version` reports the new one.

- `electron/main.js` deletes `route-cache` when `desktop-dist/BUILD_ID` differs from
  `userData/route-cache-build-id`.
- `electron/installer.nsh` deletes it on every install.
- Symptom to recognise: UI version ≠ `/api/version`. Fix: clear the cache (or reinstall)
  and hard-refresh the tab (`Ctrl+Shift+R`).

## Fork-specific behaviour (keep these contracts)

- **Pricing:** custom `openai-compatible-*` nodes resolve by identity chain
  `uuid → node prefix → baseUrl host → exact canonical model id`. Model-name globs are
  never used for custom nodes. Rates live in Settings → Pricing (kv scope `pricing`).
- **Reasoning cost:** reasoning tokens are part of `completion_tokens` for OpenAI-shaped
  APIs; only Gemini-style `reasoning_separate` usage is charged on top.
- **Cost storage:** each usage row stores `meta.costComponents`; `usageDaily` aggregates
  them. Rows with no resolvable rate keep their stored cost and are marked `priced:false`.
- **Stream termination:** peer socket closes (`TypeError: terminated`, `UND_ERR_SOCKET`,
  `other side closed`) are logged as `⚡ upstream closed`, not `✗ ERROR`. Real failures still
  use `ERROR`.
- **Aborted requests:** a stream cut before a terminal event writes an estimated usage row
  (`status:"aborted"`, `meta.estimated`) instead of disappearing.
- **Token-saver measurement:** every request writes `meta.saver.v = 1` with RTK
  before/after bytes + per-filter bytes and the caveman level (`null` = off). `v` is how the
  dashboard excludes pre-instrumentation rows; do not drop it.
  Dashboard: `/dashboard/token-saver`, API `/api/token-saver/stats?period=24h|7d|30d|all`.
- **Desktop shell:** Electron tray app, NSIS per-user install, Ctrl+Q quits, closing the
  window keeps the tray alive, gateway binds `0.0.0.0:20128`.
- **Update check:** `/api/version` must never poll the upstream npm package. Upstream
  `9router` is a different product line (0.6.x vs fork 0.5.x), and the sidebar's install
  command (`npm i -g 9router@latest`) replaced the fork with upstream. Fork builds ship
  only through this build/install pipeline, so the route reports `hasUpdate:false`
  unconditionally. `tests/unit/version-route.test.js` guards it; after an upstream merge
  re-apply this rewrite if `src/app/api/version/route.js` comes back with the npm poll.

## Tests

The suite is not all-green on a plain checkout (see `CLAUDE.md`). The alias config is
`tests/vitest.config.js`. `vitest` is not a repo dependency, and the sandbox install is
production-only, so install it first — with `npx vitest` the config import fails on
`vitest/config`:

```bash
npm i --no-save vitest
./node_modules/.bin/vitest run --config tests/vitest.config.js \
  tests/unit/usage-costs.test.js tests/unit/stream-termination.test.js \
  tests/unit/token-saver-stats.test.js tests/unit/content-chunks.test.js \
  tests/unit/param-support.test.js tests/unit/thinking-format-override.test.js \
  tests/unit/mistral-claude-stream.test.js tests/unit/mistral-large-context.test.js \
  tests/unit/vibe-cli-prompt.test.js
```

`tests/stress/vibe-stress.mjs` is the Vibe break-test harness (issue #2 children). Without
`--plan` it only lists the cases; with `--plan` it runs them against staging 20129 and
spends Vibe quota.

Alias config body (`test.resolve.alias`): `^open-sse/` → `<repo>/open-sse/`,
`^@/` → `<repo>/src/`.

Known red and not ours: `unit/openai-to-claude.test.js` (upstream regression),
`cached-token-e2e` / `request-details-tab` on Windows (`EBUSY` temp DB),
`headroom-responses-format` (V8 OOM).

## Commit style

Conventional Commits, one concern per commit. Fork commits should name the area
(`fix(stream)`, `feat(token-saver)`, `fix(desktop)`).

## Current state

- Source version **0.6.6** (upstream merged at `e6214d74`, v0.6.5; build commit `5f807862`, tagged `fork-v0.6.6`, tgz sha256
  `f7840f86…`, BUILD_ID `Pt0TLZgkDCq535JQdQqoY`): staged and installed on Windows production 2026-12-29;
  Ubuntu and Mercury2 not upgraded; pre-merge tag `pre-upstream-merge-0.6.5`. Tests: 5628 pass / 83 fail against 5372 / 65 before
  the merge; the 20 new failures also fail on plain upstream v0.6.5. Staging (snapshot data):
  `hasUpdate:false`, usage APIs 401 without a session, no analytics request, dashboard pages without
  errors or missing icons; river, deploy-ai, `cx/gpt-6.2-sol` (plain, stream, `[fast]` →
  `priority`), `cx/gpt-6.3-astra`, and a two-turn Responses tool call all 200 and priced; Vibe coding
  task correct in 6 turns. One Vibe tool call out of the first run was answered "Tool not reachable"
  without calling the tool, then 10/10 worked; the Vibe code is the same as in 0.6.5, cause not
  found. Production: route cache cleared, healthy + tray ready, river, deploy-ai and
  `cx/gpt-6.1-terra` 200 with priced rows, the coding task correct in 7 turns with 0 zero-output
  rows, no rows lost. The provider catalog sync timed out for Codex at start-up (15 s
  limit) and only logs `discovery failed codex TimeoutError`; it retries after 30 minutes and the
  static list is used meanwhile. One manual refresh (`POST /api/providers/<id>/models`) saved 18
  models.
- Test runs used to open the installed app's database: on 2026-12-29 a full run with the 0.6.6 source
  migrated the production DB (empty `thinkingCache` table and indexes added,
  `backupSchemaVersion` 2 → 3; no row changed, 0.6.5 keeps working). `tests/vitest.config.js` now
  points `DATA_DIR` at a temp folder. Because of the marker, installing 0.6.6 made no schema
  backup of its own; one was taken by hand (deleted after the checks passed).
- Source version **0.6.5** (build commit `78e7ba3e`, tagged `fork-v0.6.5`, tgz sha256 `36561ea4…`, BUILD_ID
  `j2DOyUd0KarA2ZmOPeoph`): staged and installed on Windows production 2026-12-29;
  Ubuntu and Mercury2 not upgraded. The
  spawned `vibe-acp` gets `HARNESS_ENV`: `VIBE_ENABLED_TOOLS=["r9_*"]` (allowlist, so new Vibe
  builtins stay off) plus skills, connectors, subagents, background processes and project
  context off and the minimal harness prompt; the user's own `vibe` is untouched. Small tools
  turn on Vibe 3.2.9: 17.0k → 5.6k prompt tokens. A relayed tool call now waits for the
  cancelled turn's real usage (62–75 ms, 1 s cap, then an estimate); before, those rows logged
  about 0 output tokens, so **Vibe usage in the dashboard rises without real use rising** and
  older tool-call rows stay too low. Staging: e2e 9/9; a 7-turn coding task correct on 3 runs
  (2 of them concurrent), 0 zero-output rows, 0 builtin calls, rebuilds or non-connector
  permissions. Same task on 0.6.4: also correct, but 8/9 and 4/7 rows had zero output.
  Production: route cache cleared, healthy + tray ready, river and deploy-ai 200 with priced
  rows, the coding task correct in 8 turns with 0/8 zero-output rows.
- Vibe 3.2.9 concurrency probe (2026-12-29, no code changed): the cross-feed comes from
  **overlapping `session/new`**, not from overlapping prompts. Raw `vibe-acp` without 9router
  code: parallel opens gave 3/8 sessions the other session's MCP tools, serial opens 0/8.
  Through the executor: no queue 6/18 and 23/25 turns wrong; only `session/new` queued with
  prompts parallel 0/116 wrong (up to 4 in flight). A unique MCP server name per session does
  not help. The line at fault inside Vibe was not found. The full queue is still in place.
- Source version **0.6.4** (build commit `91da1d0e`, tagged `fork-v0.6.4`, tgz sha256 `2240c844…`, BUILD_ID
  `xI7WHg0W3ppswYlip3g5P`): staged and installed on Windows production 2026-12-29; Ubuntu and
  Mercury2 not upgraded. Vibe
  thinking is tracked per ACP session. Vibe 3.2.5 made model/thinking writes session-local (they used to move every
  session), so the single cached level went wrong when conversations interleaved: against real
  3.2.9 with two sessions, 2 of 6 turns had the wrong level before the fix (asked `max`, stayed
  `high`; default turn left on `max`), 0 of 6 after. A write marks the other sessions' level
  unknown, so harnesses before 3.2.5 stay correct. The `vibe-cli` registry lists only
  `deepseek-v4-1-flash-1017` (owner's choice).
  Staging ran on 127.0.0.1:20130 with its own data snapshot, because a 0.6.3 staging from
  2026-12-24 still held 20129: health/version ok, two interleaved conversations kept their own
  context and level (log shows max/high per session), one client tool call relayed, 7/7 usage
  rows priced with components summing to cost.
  Production: route cache cleared for the build, healthy + tray ready, river and deploy-ai 1017
  requests 200 with priced rows, saver v=1. `vibe/deepseek-v4-1-flash-1017` was added to the
  `Default Key` allow list through `PUT /api/keys/<id>` (owner's request) and verified: plain,
  `max` continuation and client tool call all 200, 3 priced rows, unlisted Vibe model still 403. `nexus/auto` now returns upstream 402 (Nexus plan ended),
  so do not use it as the verify request.
- Source version **0.6.3** (build commit `fc6fb18d`, tagged `fork-v0.6.3`, tgz sha256
  `036963bf…`). `fix(auth)`: key-access matching now strips `[fast]`/`[1m]` markers from
  both sides before comparing resolved identities. Before this, a restricted key whose
  allow list carried only marked ids (e.g. `cx/gpt-6.2-sol[fast]`) denied every request:
  the chat handler strips markers before the gate runs, so the gate compared the bare
  `cx/gpt-6.2-sol` against the marked entry and returned 403. Windows production installed
  2026-12-20: route cache cleared for BUILD_ID `ZB9oYSwes1JuhCiw521Pb`, `healthy` +
  `tray ready` on 20128; real `cx/gpt-6.2-sol[fast]` → "ok", priced row 0.001371,
  `serviceTier:"priority"`. Staging 20129 reproduced the .199 config (allow list with only
  the two `[fast]` entries): marked request 200 + priority, bare variant 200, unlisted
  model still 403 — then stopped, port free. Ubuntu (`ubuntu-dell`, 192.168.1.199) upgraded to
  0.6.3 on 2026-12-20 from this AppImage (sha256 `329e4357…`, copied straight into
  `~/.local/opt/9router-0.6.3/`, desktop entry repointed): route cache cleared for BUILD_ID
  `G4bav5b7--lkkiwT6CaSK`, `healthy` + `tray ready` on 20128, `hasUpdate:false`, real
  `cx/gpt-6.2-sol[fast]` → "ok", priced row 0.001371, `serviceTier:"priority"`. 0.6.2 kept
  in `~/.local/opt/9router-0.6.2/` for rollback. The earlier interim fix (bare
  `cx/gpt-6.1-terra` + `cx/gpt-6.2-sol` added to its Default Key allow list on 2026-12-19)
  is now redundant but harmless.
- Source version **0.6.2**, branch `fork/main`, upstream merged at `2fb8f56f` (v0.6.1,
  2026-12-11; 91 commits from v0.5.123). Build commit `3e812b87`, tagged `fork-v0.6.2`;
  pre-merge tag `pre-upstream-merge-0.5.154`. Windows production + Ubuntu installed 2026-12-11:
  Windows production — route cache cleared for BUILD_ID `vID2Sujy1KS6f7bXZDRWd`,
  `healthy` + `tray ready` on 20128, one real `nexus/auto` request → glm-5p3-flash "ok",
  priced row `priced:true`, saver v=1, components summing to cost 0.000518; Ubuntu
  (`ubuntu-dell`) — AppImage sha256 `6973f9bb…`, route cache cleared for BUILD_ID
  `Ta1-Bt1iNNs5zr1bVGRtv`, healthy + tray ready, priced row 0.000966, same verify set.
  Staging 20129 stopped and free. `/api/version` reports `hasUpdate:false` on every installed
  host (the fork never advertises the upstream npm line; the 0.5.154 banner-fix build was
  superseded by this merge and never installed). 0.5.153 kept on both for rollback.
- Mercury2 (`192.168.1.210`, Windows, ssh `radioman`) upgraded 2026-12-19 from 0.5.141
  (pre-banner-fix, was advertising `hasUpdate:true`) using the existing `fork-v0.6.2`
  setup artifact, sha256 `ab622297…` — no rebuild. Route cache cleared for BUILD_ID
  `vID2Sujy1KS6f7bXZDRWd`, healthy + tray ready on 20128, `hasUpdate:false`. Verify request
  used `deploy-ai/deepseek-ai/deepseek-v4.1-flash-1017` because the only key (`mercury2`)
  allows just three models → "state-ok", priced row 0.000027568, saver v=1. Gotchas:
  the silent install kills the app, and an app launched over ssh dies with the session —
  relaunch via `schtasks /Create … /SC ONCE` + `schtasks /Run`, then delete the task.
  Pre-existing on that host: the `mistral-studio` connection returns upstream 401
  "Invalid API Key" (not upgrade-related; owner chose to leave it). Same day, model list
  synced via the dashboard API (no direct DB writes): Deploy rolled to
  `deepseek-ai/deepseek-v4.1-flash-1214` (custom model + pricing + defaultModel on both
  connections), `River` and `marin` nodes copied from the Windows main host (node +
  connection key + model + pricing for river), key `mercury2` allow-list extended with the
  three 1214 refs, stale `mistral-vibe` pricing removed. Verified per model: all `state-ok`;
  deploy/river priced with components summing to cost, marin `priced:false` (no rate on any
  host). API mutations need `x-9r-cli-token` = sha256(`machine-id` + `9r-cli-auth` +
  `auth/cli-secret`) truncated to 16 hex; `TEMP` under ssh is `D:\temp`, so use absolute
  paths for scp'd files. opencode on that host (v2.6.4, Volta) now has a new
  `~/.config/opencode/opencode.json` with provider `9router` → `http://127.0.0.1:20128/v1`,
  key `mercury2`, models deploy/river/marin 1214 only (no default model set; the key was
  later trimmed to exactly those three 1214 refs, so deploy 1017 was dropped from opencode
  too); `opencode models` lists them and one `opencode run` wrote a priced row.
- Vibe `tool_denied` relay (0.5.153): a real opencode session (`ses_d9fabcc5…`) answered from
  Vibe builtins while the client tools showed `tool_denied` — the harness dials the MCP
  connector eagerly, so `connectorLost`'s `!initSeen` guard could never fire. `connectorBypassed`
  now declares failure when the model ran a builtin and delivered no client call, retries with
  a "use the connector, not builtins" notice, escalates to a child restart, then ends loud.
  Tools-turn text is gated on a delivered client call (or a clean end), so a retried attempt's
  words never reach the client. A pre-aborted signal no longer crashes `finish()` (abort
  listener attaches after the turn exists). Coverage: exhaustive guard matrix (80 points vs an
  independent spec), declared-FSM transition coverage (18/18, suite fails on a missing
  transition), per-run invariants (single terminal, ≤3 attempts, no uncaptured call relayed,
  no retried-attempt text), A/B on pre-fix code (3 red). 97 vibe unit tests.
- Vibe connector loss on continuations (0.5.151, in production since 0.5.152 on both hosts):
  two defects made Vibe turns flaky. (1) `connectorLost()` treated "no MCP `initialize` this
  turn" as proof of loss, but the harness connects the MCP server only when a turn needs it —
  probe 8 measured fresh plain-text turns connecting 1/3 while answering correctly — so the
  executor dropped valid answers and rebuilt the session (A/B on a three-turn scenario: old
  code rebuilt on the text turn, new code did not). Loss is now declared only on a positive
  signal: the model ran a Vibe builtin (non-`other` `tool_call`, e.g. shell=execute, or a
  non-connector permission request) **without** ever touching the connector. (2) `finish()`
  deleted the ACP session's MCP token, but the session outlives the turn and the harness
  dials that URL again in the background; each 404 costs a failed discovery plus a 30 s–10 min
  process-wide backoff (emulated: six 404s, `mcp_http_error` on the next write). The session
  token now keeps an **idle stub** — same tool list (cache fingerprint unchanged), no
  delivery, permission requests refused — cleared on session eviction and child stop (probe 9:
  0 404s, next tool turn still reached the connector). Continuations also restate the
  connector contract without the schemas (`buildConnectorReminder`) so the rules do not drift
  out of a long conversation; empirically every `tool_call` in a normal connector turn is
  `kind:"other"` (including the harness's own "Searching for relevant tools"), so the new
  signal cannot false-trigger. Verified end-to-end on staging 0.5.151 (BUILD_ID
  `T1ud1zBUH6YQfOvfY1aCQ`) through the real gateway: T1 `write` relayed, T2 answered "4" with
  **0 rebuilds**, T3 `write` relayed, **0 404s**; usage rows `vibe-cli` priced with
  `meta.saver.v=1` and components (excluding the explicit `total`) summing to cost; 32/32 vibe
  unit tests. The probe scripts (`.tmp/vibe-probe/`: `exec-e2e.mjs` (executor,
  A/B vs `vibe-cli-old.js`), `staging-e2e.mjs` (gateway), `probe8/9`) were deleted 2026-12-29.
- Vibe tool-call ack (0.5.152): a real `opencode` run against staging showed the model copies
  the MCP `tools/call` return value into its own output — it called `write` with the old prose
  ack as the file body, corrupting the file, then re-read and rewrote it. Both acks are now
  JSON envelopes (`{"delivered":true,…,"do not write this object anywhere"}`; idle →
  `delivered:false`). Same `opencode` task on the live dev server afterwards: `write` →
  `edit` → `read`, correct total 114.62, no ack text in the file, **0 rebuilds / 0 404s /
  0 idle deliveries**. `handleMcpRequest` is exported and unit-tested for the ack shape.
  Learnings worth keeping: `opencode` 2.4.6 reads a project-local `opencode.json` (per
  `debug config`) so a staging provider can be pointed at 127.0.0.1 without touching the
  global config; its first turn for background helpers (title generation) sends **no tools**
  (`tools=0`), so its non-connector permission refusals there are correct, not drift.
- Vibe cross-process continuation (0.5.152 staging): the hard case is a client that exits and
  resumes in a **new process** (`opencode run` then `opencode run -c`), so the session is
  reopened and the continuation path has to re-bind the original MCP token. Two phases on
  staging 0.5.152 (`aI6XiBlG-PdwCYA0B7y65`): phase 1 created `ledger.md` with 5 lines/total
  139.00; phase 2 in a fresh process appended `snack | 12.00` and rewrote `Total: 151.00`
  (exact). Log: every continuation turn logged `mcp continuation rebind … (session token)`
  with a stable `toolsFp=59947e`, 0 rebuilds / 0 404s / 0 idle deliveries / 0 non-connector
  permissions, all 4 connector `tools/call` (`shell`→`write`/`edit`/`read`) allowed, 5 usage
  rows priced with `saver.v=1` and components summing to cost.
  Concurrency regression on the same build: two simultaneous `opencode run` clients with
  deliberately swapped content (ca: `alpha`/`bravo`, cb: `delta`/`echo`) each wrote only its
  own words to its own tokens (`ca67ae…`, `7a6793…`) — 0 cross-feed, 0 rebuilds, 0 404s.
- Vibe stream keepalive (0.5.148): a silent thinking turn used to send zero client bytes and
  could outlive client idle timeouts. The executor now emits `{role:"assistant"}` delta frames
  every 15 s (`VIBE_KEEPALIVE_MS` to observe) while a `stream:true` turn is unfinished;
  `hasValuableContent` forwards role deltas, Claude-format clients already guard
  `message_start` against repeats, and no content/usage is polluted. Verified on dev 0.5.148:
  frames at 3.56/5.55/7.55/9.55 s during silence, content at 10.70 s, then `[DONE]`; the same
  frames reset the 360 s stream-stall watchdog (a live turn is bounded by the 600 s turn
  timeout instead).
- Vibe image input (0.5.148–0.5.149): base64 data-URI images ride the ACP prompt as
  `ImageContentBlock` (`{type:"data", mimeType}` per the harness schema; max 8, newest kept,
  png/jpeg/gif/webp — the harness whitelist; oversize falls to the harness's own error). The
  executor logs `attaching N image(s) (fresh session|continuation)`, digests image bytes into
  the conversation key, and a non-data URL fails closed with 502
  `vibe-cli: image_url must be a base64 data URI`. Path 0.5.149 adds the missing capability
  entry: the four Vibe registry ids are Mistral's internal aliases
  (`deepseek-v4-1-flash-1017`, `zai-glm-5-3[-flash]`), so they fell through to text-only
  `*deepseek*`/`*glm*` patterns and `modality.js` replaced every image with
  `[image omitted: model has no vision support]` before the executor ran. `PROVIDER_CAPABILITIES`
  now carries `vibe-cli` + `vibe` overrides (chatCore resolves the id, other sites may pass the
  alias). Verified on dev 0.5.149 over a staging-data snapshot with locally rendered 7-seg
  digits: fresh turn (non-stream) answered "42", the follow-up turn with a new image
  (continuation, SSE) answered "17" — both exact, `attaching 1 image(s) (fresh session)` and
  `(continuation)` logged; a URL image → 502 with the explicit message; identical image bytes
  reuse the same harness attachment id (a probe bug that rendered both digits alike surfaced
  this). 67/67 vibe unit tests.
- Mandatory thinking floor (0.5.147, staging): every Vibe session is opened at `thinking=high`
  regardless of the client. The harness exposes `thinking` (off/low/medium/high/max) as a
  session config option, inherited globally by new sessions, and a model change resets it, so
  `_openSession` resolves the level (client `reasoning_effort`, else `high`), bounded by the
  model's `_meta.thinking_levels`, and writes it after the model write; `applyThinking` before
  every prompt re-asserts the level because another conversation may have moved the shared
  option. A client asking `reasoning_effort:"max"` gets max for its turn. Log lines:
  `session <id> model=… thinking=<level>` on open, `thinking <level>` on each change.
  Verified on 0.5.147 staging: default → `thinking=high` with no write; `reasoning_effort:max`
  → `thinking max`; the next default turn auto-re-asserted `thinking high` while the drift
  request was still queued; e2e suite 10/10; 93/93 unit tests (`vibe-thinking.test.js` 10).
- Stress run on 0.5.147 staging (2026-12-09): opencode built a full-stack ledger from a
  7 KB brief in one autonomous run (Node `node:http`+`node:sqlite` API with idempotency,
  keyset pagination and monthly summary, UI, 16 Playwright tests) — 16/16 green in ~8 min,
  38 turns, total cost $0.0132, all usage rows priced. Observations: the model misread
  nothing, self-diagnosed one Playwright trap (string `data` is JSON-encoded, needs a
  Buffer), and three continuation turns hit the known connector-init miss but self-healed
  at attempt 1 (no 502). High-thinking tools turns on a 16k-token context showed TTFT up to
  ~190 s — inside the 600 s turn timeout, but the slowest turns seen so far. opencode's
  shell tool backgrounds commands after ~0.3 s, so long test runs come back as output files
  the model must poll.
- Permission denials explained (2026-12-09, diagnosed on ubuntu `ses_da543600…`): opencode's
  report "shell and file writes are now denied by the approval callback (`tool_denied`)" is
  the Vibe harness's own ask-gate wording (`_local_actions.py`, `code="tool_denied"`), not an
  opencode or gateway error. The transport was clean: all 19 `usageHistory` rows `ok`, the 20
  opencode tool parts `completed`, the prepared PNG written. Vibe runs the session in mode
  `ask`; every gated call prompts our decider (`decidePermission` in `vibe-cli.js`), which
  approves only an allow option whose label names the connector (`mcp_r9.`) and otherwise
  answers the reject option. A model that steps outside `tools.mcp_r9.*` into a Vibe builtin
  (`bash`, file write) therefore gets `tool_denied` by design. Identical text comes from the
  orphaned-session path (no attached turn → `cancelled` after a continuation/rebuild), which
  is why the decider now logs `permission connector|non-connector turn=… call=… pick=…` and
  the ACP client logs `permission orphaned session=…`; option names are never logged (they
  can carry command text). A Windows run of the same adapter never hit it because the model
  stayed on the connector for every step. `decidePermissionOutcome` is exported and unit
  tested (9 cases in `vibe-mcp-connector.test.js`).
- Vibe client robustness (0.5.142–0.5.146, staging only): the ACP harness on one
  `vibe-acp` child cross-feeds **concurrent** prompts between sessions — a session asked to
  call `probe_2/pb` executed the other session's `probe_1/pa` first (reproduced 4/4 with two
  simultaneous tools sessions; staggered +3 s passed). All turn-creating RPCs
  (`session/new`, `session/prompt`) are now serialized (`_serializeTurn` in
  `open-sse/executors/vibe-cli.js`); conversations queue, which is fine because quota is per
  account and a child per conversation costs ~440 MB. Also shipped: continuation re-binds
  the session's original MCP token (`bindTurnToken`); a tools turn whose connector never got
  an MCP `initialize` holds its text and retries (fresh session → child restart → loud 502
  after 3) via `connectorLost`; per-turn `turn <id> start tools=N` and
  `tools/call name=… turn=…` log lines. Evidence on 0.5.146 staging: e2e suite 10/10
  (race, pair ×4, pairslow, nocal, none, multi, abort, text), two concurrent real
  `opencode` clients stayed isolated (alpha/beta/gamma vs delta/epsilon/zeta), cold
  multi-tool task wrote a correct `summary.md`, `-c` continuation recalled the right files,
  four continuation connector misses self-healed at attempt 1 with no 502, usage rows priced
  (`meta.saver.v=1`, components excluding the explicit `total` sum to cost), 84/84 unit
  tests.
- Windows production runs **0.5.149** (installed 2026-12-09, tagged `fork-v0.5.149`); data dir
  `%APPDATA%\9router`. Install verified: route cache cleared for BUILD_ID `1vXEEnRqKfA_iXTC7_uZf`,
  healthy, tray ready, zero route-cache failures, and a real `nexus/auto` request returned 200
  in 2.5s with a priced `usageHistory` row (`meta.saver.v=1`, cost 0.000944). Staging was
  exercised on 0.5.149 (`127.0.0.1:20129`, seeded from a production snapshot) and is stopped
  now; 20129 is free. Packaging hit the documented `EBUSY default_app.asar`, so it used the
  outside-the-repo workaround with a fully expanded output path (`%LOCALAPPDATA%` is not
  expanded in Git Bash).
- Vibe ACP throughput + memory (0.5.141, replaces 0.5.140 which was never installed):
  `openSession` no longer calls `session/set_config_option` when `session/new` already
  reports the requested model, and the writes that remain are serialized (`_withModelLock`)
  because the call rewrites the global user-toml and concurrent writers time out on its
  lock. Cold wave-32: 80.2s → 48.5s, 33× 30s timeouts → 0; mixed 8-way two models 15.9s.
  The client also stops `vibe-acp` after 30 min with no turn and no pending RPC
  (`VIBE_ACP_IDLE_MS` overrides for tests) and respawns lazily: Windows keeps freed heap,
  so an idle child held 440 MB after 72 sessions; idle stop returns it to 0 at the cost of
  ~6.7s on the next request only (10.1s first request vs 12.8s cold; warm ~3s).
- Vibe plan quota is reachable only through the CLI backend: `api.mistral.ai` chat returns
  402 `billing_api_budget_exhausted` (code 2303) for both the key in `mistral-studio` and
  the key the CLI stores in the OS keyring, while `/v1/models` is 200 and `vibe -p` works.
  There is no TypeScript SDK (npm `@mistralai/vibe` and `mistralai-vibe-harness` are 404);
  the official programmatic surfaces are ACP (what we use), `vibe -p`, and the experimental
  `run-server`/`--agent-socket` (not supported on Windows).
- Vibe cached-token accounting (0.5.139): the ACP prompt result's `cachedReadTokens` is now
  emitted as `cached_tokens` + `prompt_tokens_details.cached_tokens` in the executor's final
  usage chunk, so warm sessions price the cache-read portion at the `cached` rate instead of
  full input (≈34× lower on a 99%-cached continuation; the old rows overcharged ≈41×).
  Client-facing usage is +2000 tokens over the DB figure by design (`addBufferToUsage` in
  `open-sse/utils/stream.js`); cost and `usageHistory` use the unbuffered numbers.
- Sandbox copy: `boxd machine cp vm:/path ./file` with an explicit destination. The older
  `cp … - > file` under `cmd /c` silently left a stale tarball on 2026-12-09 (0.5.136 while
  the sandbox had 0.5.139); always compare sha256 after copying.
- Vibe provider hardening (epic #2, closed; children #3–#8 closed 2026-12-08/09): 30-case
  stress suite in `tests/stress/vibe-stress.mjs` (`--plan` required, spends Vibe quota).
  Final 0.5.138 sweep: 26 holds, t6 inconclusive by construction (capture only fires from a
  real MCP `tools/call`), 3 accepted limitations: `max_tokens`/`n` are not expressible over
  ACP (logged as `VIBE ignored params: …` every request), and Vibe ask mode auto-allows its
  own allowlisted shell (`ls`; outside-cwd `cat`/`curl`/reads are denied). (0.6.5 no longer
  offers Vibe's own tools.) Contracts shipped:
  multi-call relay with 150 ms flush; `stop` trimmed locally (stream-safe holdback);
  `parallel_tool_calls:false` relays one call per turn; `response_format:json_object`;
  session key ignores caveman/ponytail text appended to the system message (a saver toggle
  mid-conversation no longer orphans the ACP session); l5 shows a warm session survives
  31 min idle; l7 shows no orphan `vibe-acp` after a forced gateway kill. Dashboard-API
  calls from scripts need `x-9r-cli-token` = `sha256(machine-id + "9r-cli-auth" + auth/cli-secret)[0..16]`
  from the staging data dir.
- Desktop diagnostics (0.5.134): `electron/main.js` logs the quit source
  (`tray`/`menu`/`session-end`/`os-or-unknown`), `render-process-gone`/`child-process-gone`,
  and an `alive port=…` heartbeat every 5 min. An external kill shows as a heartbeat gap
  with no `quit` line. Added after production went down twice (2026-12-05 ~04:50Z and
  ~05:08Z) with no WER entry, crash dump, Defender hit, event-log entry, reboot, or
  `uncaughtException` line; cause still unattributed. Neither packaging (`electron-builder`
  has no process-kill code) nor `scripts/desktop-install.mjs --check` can stop the running
  app — only the installer itself. Watch `%APPDATA%\9router\desktop\desktop.log` on the next
  exit. Staging 0.5.134 verified: healthy, `nexus/auto` request → 200, usage row priced with
  components summing to total.
- Stream default (0.5.133): a request with **no `stream` field** is now non-streaming, matching
  OpenAI's default. The old default treated it as SSE, so an upstream that answered plain JSON
  (the outbound body carried no stream flag either) was forwarded verbatim by the passthrough
  stream and terminated with a stray `data: [DONE]` under `text/event-stream`. Streaming now
  happens only when asked explicitly (`stream:true`), on an always-SSE source format
  (antigravity/gemini/gemini-cli), for a `forceStream` provider (which converts SSE→JSON), or
  when `Accept` prefers SSE over JSON (`resolveClientStreaming` in
  `open-sse/config/runtimeConfig.js`, used at `open-sse/handlers/chatCore.js`). Verified on
  staging and production: `nexus/auto` with no `stream` → 200 `application/json`, no `[DONE]`;
  `stream:true` → SSE ending `data: [DONE]`; `cx/gpt-6.2-sol` (forceStream) no `stream` → 200
  JSON; usage rows priced (`client-streaming-default.test.js` 8/8).
- Custom OpenAI-compatible thinking (0.5.132): a custom `openai-compatible-*` node always emits
  the OpenAI wire (`reasoning_effort`), never the model-name-implied family shape
  (`thinking:{type}`). Fixes 422 `extra_forbidden` when a Mistral-host node routed a
  deepseek-named model (Mistral view quota was charged to the wrong key because the request
  422'd rather than being accepted). `paramSupport` also strips `thinking`/`thinking_budget`/
  `enable_thinking` for any node whose baseUrl host resolves to `api.mistral.ai`. Verified in
  production: `mistral-vibe/deepseek-v4-1-flash-1017` stream + non-stream → 200, usage rows
  priced with saver v=1; built-in providers unaffected (`thinking-format-override.test.js`
  5/5, `param-support` 19/19, `usage-costs`, `stream-termination` all green).
- gpt-6.2 pricing (0.5.131): `MODEL_PRICING` gains `gpt-6.2-sol` (in 2 / out 10 / cached 0.1 /
  reasoning 10 / cache_creation 2.5 per 1M) and `gpt-6.2-astra` (in 8 / out 40 / …), sourced from
  the models.dev `openai` listing; long-context premium not modelled (one rate per model).
  Fast mode on these ids prices at 1.5×. Verified in production: `cx/gpt-6.2-sol` → 200 priced
  (0.000918), `cx/gpt-6.2-sol[fast]` → 200 `serviceTier: priority` cost 0.001377 = exactly 1.5×.
  Historical gpt-6.2-sol rows written on 0.5.130 stay `priced:false` (deliberately not backfilled).
- Codex Fast mode (`[fast]` marker, 0.5.130): any client appends `[fast]` to a Codex model
  (`cx/gpt-6.1-terra[fast]`, composable with `[1m]` → `…[1m][fast]`) and 9router sends
  `service_tier:"priority"` upstream; clients with their own `service_tier` keep it. A model
  alias may also target a marked id (`fast-astra` → `cx/gpt-6-astra[fast]`), re-parsed after
  resolution. Usage rows record `meta.serviceTier` and price the tier at 1.5× (priority).
  Verified in production: `cx/gpt-6.1-terra[fast]` → 200, `serviceTier: priority`, cost exactly
  1.5× the base row. Codex CLI itself needs no marker (it sets the tier from its own config).
- Cloudflare: `cloudflare-ai` honours `providerSpecificData.gatewayId` (AI Gateway
  `/compat/chat/completions` + `cf-aig-authorization`); the production connection `k-0` uses
  `gatewayId=proxy`, so `custom-token-router/...` custom-provider models route. Test/validate
  probe an enabled model (custom first in gateway mode, else enabled built-in chat model,
  else `@cf/openai/gpt-oss-20b`) instead of clef-flash. Connections with a gateway id show a
  `via gateway` badge on the provider page (0.5.129).
- Staging evidence (2026-11-28, 0.5.129): Test → valid; validate with gateway psd → valid;
  real chat `cf/custom-token-router/deepseek/...` (stream + non-stream) → 200 and
  `usageHistory` rows `provider: cloudflare-ai` with cost components summing to total; badge
  rendered on the staging dashboard. The first request against a freshly seeded staging DB
  wrote no usage row (seen again on 0.5.129); the next requests do.
- Windows box **Mercury2** (`192.168.1.210`, Win 11, console session) runs **0.5.141**
  (installed 2026-12-09 from the same setup exe, registry version 0.5.141). Remote install:
  scp `9Router-<ver>-setup.exe` to the profile temp, `Start-Process -ArgumentList '/S' -Wait`,
  then start the app in the user's **console** session — ssh runs in session 0, so a plain
  `Start-Process 9Router.exe` would be invisible; a one-shot
  `schtasks /Create ... /IT` + `schtasks /Run` + delete launches it in session 1. Verified:
  route cache cleared for the new build, healthy, tray ready, `/api/version` 0.5.141, and a
  real `deploy-ai/deepseek-ai/deepseek-v4.1-flash-1017` request 200 in 2.3s with a priced
  row (components sum to total, saver v=1). That box's `mistral-vibe` / `mistral-studio`
  connections return upstream 401 `Invalid API Key` — a data problem there, not the build.
  Vibe CLI (3.2.1) is installed there via `uv tool install mistral-vibe --python 3.12`
  (default Python lacks a tree-sitter wheel and fails on MSVC); it lands in
  `%APPDATA%\uv\tools\mistral-vibe\Scripts`, which the executor resolves directly, but it
  has no valid key yet. `vibe` reads `MISTRAL_API_KEY` from the env when present and the
  Windows Credential Manager otherwise; the keyring is unreadable from an ssh (session 0)
  process, so authenticate in the user's session with `vibe --setup` (keyring) or set a
  user-level `MISTRAL_API_KEY` and restart the app.
- Ubuntu x64 AppImage **0.5.152** live on `ubuntu-dell` in `~/.local/opt/9router-0.5.152/`
  (0.5.150 kept for rollback), desktop entry rewritten explicitly, relaunched 2026-12-09 via
  `gtk-launch` in the GNOME/Wayland session. Artifact `9Router-0.5.152-x86_64.AppImage`
  (146,228,929 bytes, sha256 `abdf6af9…`, commit 57c99c55), built on `rerun-build`,
  hash-verified after copy out and again on the host. Verified: BUILD_ID `oSLZBM6RA8Sqm6Rd8Qz6G`,
  route cache cleared for it, healthy, tray ready, `/api/version` 0.5.152, and one live
  `deploy-ai/deepseek-ai/deepseek-v4.1-flash-1017` request → 200 "ok" in 1.6 s. Stopping the
  old build needed killing the orphaned `next-server` child (pid from `ss -ltnp`) as well as
  the AppImage main, or 20128 stays bound.
  Pricing gap found and fixed there: the `deploy-ai` node's prefix is `deploy-ai`, and this
  box's kv never had the `deploy-ai` rate scope (every 0.5.150-era row for that connection is
  `priced:false`, cost 0), so the first post-upgrade request also priced false. Added the
  same rates Windows carries (in 0.1 / out 0.35 / cached 0.003 / reasoning 0.35) through
  `PATCH /api/pricing` with the local CLI token → next request `priced:true`, components sum
  to cost 0.00002232, saver v=1.
- Ubuntu x64 AppImage **0.5.150** history: `~/.local/opt/9router-0.5.150/`
  (0.5.152 above supersedes it), desktop entry rewritten explicitly (no sed), data
  `~/.local/share/9router-linux-desktop`. Artifact `9Router-0.5.150-x86_64.AppImage`
  (146,224,766 bytes, sha256 `4a93e92d…`, commit eb3c13ed), built on `rerun-build`,
  hash-verified after copy out and again on the host. Verified: BUILD_ID
  `VQwTjm4sM8UzQXt_4uqoV`, route cache cleared for it, healthy, tray ready,
  `/api/version` 0.5.150, and one live tools-bearing `vibe/deepseek-v4-1-flash-1017` request
  → 200 `tool_calls` that logged
  `permission connector turn=… call=effect-… pick=allow_once options=[allow_once:… reject…]`
  — the new attributing line works in the shipped bundle. Usage row priced (`priced:true`,
  cost 0.0000951, components sum to total, saver v=1).
- Ubuntu x64 AppImage **0.5.149** history: `~/.local/opt/9router-0.5.149/`, artifact
  `9Router-0.5.149-x86_64.AppImage` (146,224,819 bytes,
  sha256 `18b03300…`, commit 53a47aa0); its desktop-entry sed also rewrote `DATA_DIR` and
  `StartupWMClass` (any `9router-[0-9.]*` match) and had to be repaired — 0.5.150 writes the
  entry explicitly instead.
- `boxd machine cp` needs an absolute Windows destination: `./file` silently hangs
  (killed after minutes, no file anywhere); `C:/Users/…/Temp/file` works but is not quick —
  a 146 MB AppImage took ~7 min with no progress output, so check the target file's size and
  sha256 rather than assuming a quiet run means a stuck one.
- Saver measurement so far: 28 instrumented rows, all caveman ON, RTK hit on 27 of them
  (~402 KB prompt bytes removed).
- Pending, not started: caveman OFF cohort needs a comparable window before the Token Saver
  comparison is meaningful; RTK effectiveness should be read after ~1–2 weeks of traffic.
- Pending: production traffic through the Cloudflare gateway should be confirmed from real
  client requests. Owner-verified so far: one prod request `cf/custom-token-router/...` → 200
  with a `cloudflare-ai` usage row (cost 0.00006468). The registry still lists deprecated CF
  ids (`kimi-k2.5` → `kimi-k2.6`, `llama-3.1-8b-instruct-awq` returns 410).
