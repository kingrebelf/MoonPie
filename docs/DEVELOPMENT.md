# Development

How the repository is laid out, how to build and test it, and how to add a route, a worker or a model. The
design contract is [ARCHITECTURE.md](ARCHITECTURE.md): if code and that file disagree, fix one of them in the
same change.

## Layout

npm workspaces (`packages/*`, `apps/*`, `installer`), Node 22, TypeScript in strict mode. Model inference is
Python and lives in `workers/`.

| Path | Package | What |
|---|---|---|
| `packages/shared` | `@moonpie/shared` | Types, zod schemas and constants shared by server, web and desktop: the API contract in code (`config.ts`, `routes.ts`, `auth.ts`, `agents.ts`, `monitor.ts`, `contracts.ts`, `errors.ts`) |
| `packages/harness` | `@moonpie/harness` | The agent engine: loop, tools, permissions, memory, skills, MCP, environments, `AgentPool` ([README](../packages/harness/README.md)) |
| `packages/ui` | `@moonpie/ui` | Design system: tokens, themes, icons, charts, shared React components ([README](../packages/ui/README.md), [THEMES.md](THEMES.md)) |
| `apps/server` | `@moonpie/server` | The gateway and control plane: Fastify, SQLite through `node:sqlite` ([README](../apps/server/README.md)) |
| `apps/web` | `@moonpie/web` | Web UI (React + Vite), served by the server |
| `apps/desktop` | `@moonpie/desktop` | Electron desktop agent app ([DESKTOP.md](DESKTOP.md)) |
| `workers/` | — | Python model workers, one folder each, plus the shared runtime in `workers/common` ([README](../workers/README.md), [PROTOCOL](../workers/PROTOCOL.md)) |
| `sensors/` | — | Optional root helper for wall and CPU power ([README](../sensors/README.md)) |
| `installer/` | `@moonpie/installer` | `moonpie-setup`: the guided installer, and the model catalogue in `installer/catalog/` |
| `deploy/` | — | systemd unit templates |
| `scripts/` | — | `release-check.sh`, [the release gate](#the-release-gate), and `tree-fingerprint.sh` |
| `docs/` | — | This documentation |

Inside `apps/server/src`: `http/` (listeners, the route registry, security headers), `auth/`, `admin/` (admin
routes), `llm/` (router, replicas, batches, decisions), `queue/`, `ratelimit/`, `supervisor/` (children, the
tunnel), `usage/`, `db/` (migrations), `config/`, and the four extensions `pool/`, `generators/`, `monitor/`,
`agents/`, wired in `extensions.ts`.

## Prerequisites

| Need | For |
|---|---|
| Node.js 22.5 or newer, npm | Everything in TypeScript. `node:sqlite` is used; no native database module |
| Python 3.11 with `starlette`, `uvicorn`, `httpx`, `pytest` in `workers/.venv` | The worker protocol tests, and the server's pool and generator tests (they start `workers/dev/fake_worker.py`) |
| `bubblewrap` | The sandbox tests in `apps/server/test/agents/` (they skip themselves where it cannot run) |
| `git` | Project clone tests |
| A GPU, model weights, the per-worker Python environments | Only to run real models. No test needs them |
| `llama-server` | Only to serve a real LLM. Tests use `apps/server/test/fake-llama.mjs` |

## Build

```sh
npm install                 # at the repo root, once
npm run build               # shared, harness, server, web: in that order
```

The order matters because packages import each other's built output (`dist/`):

```sh
npm run build -w @moonpie/shared
npm run build -w @moonpie/harness
npm run build -w @moonpie/server       # needs shared and harness
npm run build -w @moonpie/ui
npm run build -w @moonpie/web          # needs shared and ui
npm run build -w @moonpie/desktop      # needs shared and harness; node scripts/build.mjs
npm run build -w @moonpie/installer
```

Run a development server against a throwaway data directory:

```sh
export MOONPIE_HOME=/tmp/moonpie-dev
apps/server/bin/moonpie-server create-owner --username owner
apps/server/bin/moonpie-server create-key --name dev --scopes admin
apps/server/bin/moonpie-server start
```

For work without a GPU put this in `$MOONPIE_HOME/config.json`: `"pool": {"simulate": true, "gpus": [{"index": 0,
"vram_mb": 32768}]}`, and add an LLM entry of `type: "external"` that points at any OpenAI-compatible server.
`pool.models.<id>.dev_spec` lets `workers/dev/fake_worker.py` stand in for a generator model.

The web UI in development: `npm run dev -w @moonpie/web` (Vite on `127.0.0.1:7810`), or `npm run dev:mock -w
@moonpie/web` with mocked data.

## Tests

| Package | Command | Notes |
|---|---|---|
| All | `npm test` | Runs `test` in every workspace that has one |
| `@moonpie/server` | `npm test -w @moonpie/server` | vitest. Unit tests plus integration tests that boot real servers against the fake llama-server and the fake worker on a simulated 4-GPU machine |
| `@moonpie/harness` | `npm test -w @moonpie/harness` (`test:watch` for watch mode) | vitest, with a scripted fake LLM |
| `@moonpie/ui` | `npm test -w @moonpie/ui` | vitest |
| `@moonpie/web` | `npm test -w @moonpie/web` | vitest |
| `@moonpie/desktop` | `npm test -w @moonpie/desktop`; `npm run test:e2e -w @moonpie/desktop` | vitest; Playwright end-to-end tests against a private server and a real model (not part of the release gate) |
| `@moonpie/installer` | `npm test -w @moonpie/installer` | vitest |
| Web UI, end to end | `node e2e/real-server.mjs --home <dir> --fresh`, then `node e2e/run.mjs --home <dir>` (both in `apps/web`, after building the web app) | A real server with fake workers and an `external` LLM; steps in `apps/web/e2e/steps/`. Not part of the release gate |
| Workers | `workers/.venv/bin/python -m pytest workers/common/tests -q` | Protocol conformance and the fake worker, no GPU |
| Everything | `scripts/release-check.sh` | [The release gate](#the-release-gate) |
| One worker, static check | `<python_env>/bin/python workers/<id>/worker.py --self-check` | Imports and weight paths, under the worker's own interpreter |

`@moonpie/shared` has no tests of its own; it is exercised by every other package.

### Ports

Everything below binds loopback only. Keep these ports free when you run the suites, and keep new tests inside
the ranges. The "Where" column names the file that picks the port.

| Port or range | Used by | Where |
|---|---|---|
| 7710 to 7719, 7732 to 7749 | Server integration and security test servers: listeners, and small HTTP fixtures of single tests. A random free port in 7710 to 7749 that is not one of the web end-to-end server's (7720 to 7731) | `freePort` in `apps/server/test/helpers.ts`; `test/security/full-server.ts` takes one per listener profile from it |
| 7740 to 7749 | Agent test servers (inside the range above) | `apps/server/test/agents/helpers.ts` |
| 7750 to 7779 | Pool and generator test servers (listeners) | `apps/server/test/generators/helpers.ts`, `test/pool/constraints.test.ts`, `test/pool/llm-retry.test.ts` |
| 7760 to 7779 | Monitor test servers (inside the range above) | `apps/server/test/monitor/helpers.ts` |
| 7760 and up | Fake `llama-server` replicas of `test/integration/replicas.test.ts` (`settings.llm.port_base: 7760`) | the test file |
| 7780 and up | Fake `llama-server` replicas of pool and generator test servers (`settings.llm.port_base: 7780`) | `test/generators/helpers.ts`, `test/pool/scheduler.test.ts`, `test/pool/llm-retry.test.ts`, `test/generators/mixed.test.ts` |
| 7784 | The private server of the desktop end-to-end tests (`MOONPIE_E2E_PORT`) | `apps/desktop/e2e/global-setup.ts` |
| 7720 to 7725 | The web end-to-end server: `full`, `public-api`, and the four `studio:*` listeners (`E2E_PORT_BASE`) | `apps/web/e2e/real-server.mjs` |
| 7810, 7820 | Web dev server (`npm run dev`, `dev:mock`); mock preview (`preview:mock`) | `apps/web/package.json` |
| 9460 to 9499 | Fake workers started by the worker protocol tests (9499 is also used for two start-up checks) | `workers/common/tests/conftest.py` |
| 9500 to 9599 | Fake workers of the server's pool and generator tests. `pool.worker_port_base` is 9500 by default there; single files use 9540, 9560 and 9580 | `test/generators/helpers.ts`, `fake-cutout-to-3d.test.ts`, `pool/constraints.test.ts`, `followups.test.ts` |
| 9600 to 9699 | Fake workers of the web end-to-end server (`E2E_WORKER_PORT_BASE`); 9645 is its fixture server (`E2E_FIXTURE_PORT`) | `apps/web/e2e/real-server.mjs`, `lib.mjs` |
| 18500 | A real development model, if one runs. The agents' `live.test.ts` (`MOONPIE_DEV_MODEL_URL`), the desktop e2e (`MOONPIE_E2E_UPSTREAM`) and the web e2e server use it; the first two skip or fail without it | |
| A port the OS picks | The harness tests, one fixture in `test/integration/llm.test.ts`, and the desktop e2e's private `sshd` | `listen(0)` |

The 7710 to 7749 range contains the web end-to-end server's ports (7720 to 7725, with 7726 to 7731 kept
for it too): `freePort` never picks 7720 to 7731, so the server suite and the web end-to-end run (and
`scripts/release-check.sh`) can run side by side in either order. The 7760 to 7779 range is shared between
monitor test servers, generator test servers and the replicas of `replicas.test.ts`; each helper probes before
it binds.

The installer's tests bind no port. Its recorded end-to-end run (`installer/test/e2e/*.txt`) used 7790 and 7791.

A server with **default settings** uses 7700 for its listener, 7300 and up for managed `llama-server` replicas
(`settings.llm.port_base`; up to 200 ports from there are tried), 9300 to 9399 for workers and 9400 to 9499 for the second
port of two-GPU workers (`pool.worker_port_base`), and 20241 for cloudflared's metrics
(`settings.tunnel.metrics_port`). None of these is in a test range, except that a default server with two-GPU
workers and the worker protocol tests both use 9460 to 9499.

Run one file or one test:

```sh
npm test -w @moonpie/server -- test/pool/decide.test.ts
npm test -w @moonpie/server -- -t "contains a fork bomb"
```

## The release gate

`scripts/release-check.sh` runs everything that has to be true before a deploy, in one go, and writes the
"tests green" marker that a deployment preflight can check before it switches to this code.

```sh
scripts/release-check.sh                     # the whole gate (about 10 minutes; the server suite is most of it)
scripts/release-check.sh --list              # the steps and the command behind each
scripts/release-check.sh --only docs         # one group or one step; repeatable, commas allowed
scripts/release-check.sh --skip test-server  # everything but that step or group
scripts/release-check.sh --no-marker         # run everything, leave the marker alone
scripts/release-check.sh --fail-fast         # stop at the first failed step (default: run them all)
scripts/release-check.sh --log-dir <dir>     # where the step logs go (default: a new directory under $TMPDIR or /tmp)
```

The steps, in order (groups in brackets):

| Step | What |
|---|---|
| `toolchain` [lint] | Node 22.5 or newer, npm, a git checkout with a commit, `node_modules` installed, `workers/.venv` with pytest, httpx, starlette and uvicorn, the fingerprint script. Notes when ffmpeg is missing |
| `build-shared`, `build-harness`, `build-ui`, `build-server`, `build-web`, `build-installer`, `build-desktop` [build] | `npm run build` of each package (`build-web`: staged, then merged into `apps/web/dist`; see below) |
| `typecheck-shared`, `-harness`, `-ui`, `-server`, `-web`, `-desktop`, `-installer` [typecheck] | `npm run typecheck` of each package |
| `sh-syntax`, `js-syntax`, `py-syntax`, `json-syntax` [lint] | `bash -n` on every `.sh`; `node --check` on `.mjs`, `.cjs` and the `bin` entries; Python files of `workers/` and `sensors/` parsed, never imported; hand-written JSON parsed (worker manifests, the installer catalogue and examples, deploy files, `package.json` files) |
| `shellcheck` [lint] | Skipped with a note when `shellcheck` is not installed; that does not block the marker |
| `docs-links`, `docs-config`, `docs-models`, `docs-risk` [docs] | `node docs/check-links.mjs`, `node docs/gen-config-reference.mjs --check`, `node docs/gen-models.mjs --check`, `node docs/gen-risk-table.mjs --check` |
| `deploy-config` [docs] | Validates an owner's private production config (`deploy/<name>/validate-config.mjs`, gitignored) when that folder exists; otherwise skipped with a note, which does not block the marker |
| `test-harness`, `test-ui`, `test-web`, `test-desktop`, `test-installer` [test] | `npm test` of each package (desktop: unit tests only) |
| `test-workers` [test] | `workers/.venv/bin/python -m pytest workers/common/tests -q -p no:cacheprovider` |
| `test-server` [test] | `npm test -w @moonpie/server` |

What it does and does not do (from the script's header):

- Every selected step runs even after a failure, unless `--fail-fast`. Each step's output goes to
  `<log dir>/<step>.log`; the terminal gets one PASS or FAIL line per step and a summary table. A step is killed
  and counted as failed after `RELEASE_CHECK_STEP_TIMEOUT` seconds (2700).
- Exit code 0: all passed. 1: something failed or was cut short. 2: wrong usage.
- It starts and stops no service, uses no network, loads no model and uses no GPU (`CUDA_VISIBLE_DEVICES` is
  empty for every step). `MOONPIE_*` variables of the caller are not passed to the steps, so no suite can pick up
  a real data directory. The only ports used are the ones in [Ports](#ports).
- The build steps rewrite `apps/*/dist`, `packages/*/dist`, `installer/dist` and `apps/desktop/out` in place. A
  server that runs from this checkout serves those files. `--skip build` leaves them alone. The web build is the
  exception that makes the gate safe beside a running web end-to-end server: `vite build` (which empties its output
  directory first) writes into a staging directory, and the result is copied over `apps/web/dist`, assets first
  and the two pages last, deleting nothing. Old hashed assets stay until a plain `npm run build -w @moonpie/web`.
- It runs unit suites only: no Playwright or Electron end-to-end run, and no server on the web end-to-end ports
  (7720 to 7731, 9600 to 9699).
- **The marker** is `$MOONPIE_HOME/install/tests-green` (`MOONPIE_HOME` defaults to `~/moonpie-data`). Its
  content is the two lines `scripts/tree-fingerprint.sh` prints: the git commit and a sha256 of
  the source tree. It is written only when every step ran (no `--only`, no `--skip`), every step passed, and the
  fingerprint is the same after the run as before it. When a run fails and the marker on disk vouches for exactly
  this code, the marker is removed. `--no-marker` neither writes nor removes it.

The gate was run in full on 2026-11-23 (20:27, tree `110a67339c5b`): every step passed (server 762, harness 716,
ui 436, web 339 + 5 skipped, desktop 149, installer 66, workers 84 tests; shellcheck skipped, not installed),
in about 10.5 minutes, with the web end-to-end server's ports left alone.

## CI and desktop releases

Two GitHub Actions workflows live in `.github/workflows/`:

| Workflow | When | What |
|---|---|---|
| `ci.yml` | every push to `main`, every pull request | `npm ci`, the build, the type checks, and the unit suites of the installer, the desktop app, the packages, the web UI and the server, on one Ubuntu runner (no GPU: the server's tests use fakes) |
| `desktop.yml` | a tag `v<version>`, or "Run workflow" | Builds the desktop app on `windows-latest` (NSIS installer + portable exe), `ubuntu-latest` (AppImage + deb) and `macos-latest` (dmg + zip, arm64 and x64; that leg may fail or be skipped with the `mac` input without holding up the release), stamps the tag's version into it, writes `SHA256SUMS` over every file, checks the files (`.github/scripts/inspect-release.sh`: names, the `.app` inside the dmg and zip, the NSIS installer, the deb, the update feeds) and attaches everything to the GitHub Release of the tag. A tag with a `-` is a pre-release |

To release: bump `version` in `package.json` and `apps/desktop/package.json`, commit, `git tag v<version> && git push
origin v<version>`. Servers then fetch that release in the installer's "Desktop app" step and with
`moonpie-setup update-desktop`. Code signing is off until the repository has the secrets listed at the top of
`desktop.yml` (`MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`,
`WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`); each hook is skipped when its secret is missing. macOS runner minutes count
ten times on a private repository: the jobs use the npm cache, skip the Electron and browser downloads `npm ci`
would make, and build both Mac architectures in one job.

Test runs: pushes to a branch named `ci-test` and tags `v*-ci.*` (draft pre-releases) also write a short report
to the `ci-results` branch (`.github/scripts/report.sh`), so a run can be read with plain git where no API token is
at hand. Delete both, and the draft release, afterwards.

## Building releases without GitHub

GitHub Actions is one way to make the desktop builds; these scripts are the other, on machines you have. Each
builds one commit, checks the files, and publishes them to a Moon-Pie server, where the Downloads page and the
apps' updater pick them up at once.

| Builds | On | Script |
|---|---|---|
| Windows: NSIS installer + portable exe, `latest.yml` | a Windows PC | `scripts/build-desktop-windows.ps1` |
| Linux: AppImage + deb (+ rpm when `rpmbuild` is installed), `latest-linux.yml` | the server itself, or any Linux box | `scripts/build-desktop-linux.sh` |
| macOS: dmg + zip, arm64 + x64, `latest-mac.yml` | a Mac (untested; Mac builds are not published yet) | `scripts/build-desktop-mac.sh` |

**On the Windows PC** (PowerShell 5.1 or 7; Git and Node.js 22 are offered through winget if missing, after a yes):

```powershell
# once: allow this one script to run (or start it with: powershell -ExecutionPolicy Bypass -File ...)
Invoke-WebRequest https://raw.githubusercontent.com/kingrebelf/MoonPie/main/scripts/build-desktop-windows.ps1 -OutFile build-desktop-windows.ps1   # or copy it from a clone
powershell -ExecutionPolicy Bypass -File .\build-desktop-windows.ps1 -RepoUrl https://github.com/kingrebelf/MoonPie.git -Server https://ai.example.com
# later releases: the clone in %USERPROFILE%\Moon-pie-build is updated
powershell -ExecutionPolicy Bypass -File .\build-desktop-windows.ps1 -Ref v0.2.0 -Version 0.2.0 -Server https://ai.example.com
```

It asks for an API key with the `downloads:publish` scope (web UI → API keys → Create → "Publish desktop builds")
with a hidden prompt; `-ApiKey` or `$env:MOONPIE_PUBLISH_KEY` work too. The key stays in memory. A private repository
is cloned with your own Git login (Git Credential Manager opens a browser); the script never asks for a token.
`-NoPublish` builds and checks only. The files and `SHA256SUMS` end up in `moonpie-release-<version>` next to the
clone, and the summary lists each file with its size, sha256 and public link.

**On the server** (builds in a throwaway worktree, never in your checkout):

```sh
scripts/build-desktop-linux.sh --ref v0.2.0                     # publish into this machine's $MOONPIE_HOME (moonpie-server publish-desktop)
scripts/build-desktop-linux.sh --ref v0.2.0 --server https://ai.example.com   # or over HTTP, from any Linux box
```

**By hand:** `moonpie-server publish-desktop --dir <folder>` (on the server) or
`node scripts/publish-desktop.mjs --server https://ai.example.com --dir <folder>` (from anywhere) publish a folder of
release files.

How publishing works (`PUT /api/system/downloads/{name}`, `apps/server/src/admin/publish.ts`): only release names
are accepted; files go up in chunks of at most 64 MiB (under Cloudflare's 100 MB request limit) and an interrupted
upload resumes where it stopped; the sha256 named by the client is checked before the file is renamed into place;
the server keeps `SHA256SUMS` itself, so a Windows build from the PC and a Linux build from the server end up in one
list; the newest two versions are kept (`keep`), older ones removed. Every publish and removal is audited.

### A self-hosted GitHub Actions runner (optional)

Actions minutes are not needed with a self-hosted runner: it is free for private repositories, and the jobs run on
your own machines. Register the Windows PC and the Linux server as runners (repository → Settings → Actions →
Runners → New self-hosted runner; it installs a small service), with the labels `windows` and `linux`. Then change
`runs-on` in `.github/workflows/desktop.yml` to `[self-hosted, windows]` / `[self-hosted, linux]` (or make it a
workflow input). The runner executes whatever a workflow on that repository asks, so use it only on a private
repository whose pushers you trust. Not set up or tested here.

## Type checking

```sh
npm run typecheck                     # every workspace
npm run typecheck -w @moonpie/server
```

`tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `module` and `moduleResolution` `NodeNext`, target
ES2023. There is no separate linter or formatter configuration in the repository; the type checker and the tests
are the gate.

## Conventions

These are what the existing code does; follow them.

- **ES modules everywhere.** Relative imports carry the `.js` extension (`import { x } from './y.js'`).
- **Schemas first.** Anything that crosses a process boundary (config, request bodies, wire shapes) is a zod
  schema in `packages/shared`, and the type is inferred from it. Config keys get a default and a `.describe()`:
  the description is what `GET /api/settings/schema` and [CONFIGURATION.md](CONFIGURATION.md) show.
- **Names on the wire are `snake_case`**; TypeScript identifiers are `camelCase`. Times on the wire are epoch
  seconds; durations say their unit in the name (`_s`, `_ms`, `_mb`).
- **Errors** are thrown as `ApiError(status, code, message)` with a code from `ERROR_CODES`
  (`packages/shared/src/errors.ts`). The server renders them in the dialect of the route. Messages are plain
  sentences that say what to do; never include a secret or an internal path.
- **Handlers do not repeat cross-cutting work.** Auth, scope checks, CSRF, rate limits, body limits, security
  headers, CORS and error rendering are done around the handler.
- **Every admin action is audited**: `ctx.audit.record({action, actor, target, ip, detail})`. Never put a secret
  in `detail`.
- **Secrets**: only in `secrets/`, read through `ctx.secrets`. Tokens reach children through the environment,
  never argv. Nothing secret in logs, responses, the audit log or the repository.
- **Database**: new core tables go in a new entry appended to `apps/server/src/db/migrations.ts`. Never edit an
  existing migration.
- **No `/internal/*` routes**, and every route names its profiles. The registry enforces both.
- **Pure decisions, thin executors.** Logic that can be a pure function is one (`pool/decide.ts`,
  `queue/fair-queue.ts`), with table-driven tests.
- **Comments say why**, in full sentences. Doc comments on exported things.
- **Tests state the claim they prove** in their name ("cannot read the master key, the database or anything else
  under MOONPIE_HOME"). A security claim in a README names its test.
- **Workers** do no model work at import time, bind loopback only, check the token on every route but `/health`,
  and take their limits from their manifest.

## Adding a route or an extension

Routes are declared as `RouteDef` objects and added to the registry before the listeners are built. The full
interface description is in `apps/server/README.md`, "Plugging in"; in short:

```ts
ctx.routes.add({
  method: 'POST',
  path: '/v1/things',
  profiles: API_PROFILES,          // ['full', 'public-api']; ADMIN_PROFILES = ['full']; or ['studio:images']
  auth: { scope: 'llm' },          // 'public' | 'session' | 'setup' | { scope }
  dialect: 'moonpie',              // error shape: 'moonpie' (default) | 'openai' | 'anthropic'
  bodyLimit: 4 * 1024 * 1024,      // bytes; 'llm' for the LLM limit; default settings.limits.body_bytes
  generation: true,                // counts against settings.limits.global_rpm
  handler: async (rc) => ({ ok: true }),   // return JSON, a Buffer, or undefined (204); throw ApiError
});
```

Steps for a new route:

1. Add the path to `ROUTES` in `packages/shared/src/routes.ts` and the request and response schemas to the
   fitting file in `packages/shared/src/`.
2. Register the route in the module that owns it (`admin/*.ts`, `llm/routes.ts`, or an extension's `register`).
3. If it changes anything, write an audit record.
4. Add a test that boots a server and calls it (see `apps/server/test/helpers.ts`).
5. Document it in [API.md](API.md), and in ARCHITECTURE.md if it is part of the contract.

A new feature area is a `ServerExtension` (`{name, register(ctx), start?(ctx), stop?(ctx)}`) in its own directory
under `apps/server/src/`, added to the list in `apps/server/src/extensions.ts`. Its config section is an open
object in the shared schema: validate it with your own zod schema, as `pool/config.ts` and `monitor/config.ts`
do, and add that schema to `docs/gen-config-reference.mjs`.

Every setting needs a help entry: what it does, when to change it, its risk (`safe`, `caution` or `danger`) with misuse
examples, the recommended value and, for numbers, the unit and range. Entries live in
`packages/shared/src/help/settings/<area>.ts`, keyed by config path (`*` for record keys and list items); the settings
forms, the desktop app and the risk table in SECURITY.md read them. `apps/server/test/unit/settings-help.test.ts` fails,
listing the paths, while a setting has none (a new extension section is also added to its `SECTION_SCHEMAS`); after a
change run `node docs/gen-risk-table.mjs`. A `danger` entry with `riskyWhen` makes the web UI ask for confirmation
before that value is saved.

## Adding a worker

A worker is a folder under `workers/` with `worker.py`, `manifest.json`, `README.md` and its requirements files.
The contract is [workers/PROTOCOL.md](../workers/PROTOCOL.md).

1. **Write `worker.py`** on top of the shared runtime (`workers/common/moonpie_worker`): subclass `Worker`,
   implement `load()` and the job function, write outputs into the job's `output_dir` under fixed names, report
   progress through the `JobContext`. Heavy imports go inside `load()`. `workers/dev/fake_worker.py` is the
   smallest complete example.
2. **Write `manifest.json`.** The fields the scheduler reads:

   | Field | Meaning |
   |---|---|
   | `id`, `kind` | Worker id (= folder name) and model kind (`image`, `cutout`, `3d`, `sound`, `video`, `avatar`, `voice`) |
   | `python_env`, `entry`, `spawn` | The Python environment, the script, and `{cwd, env, args}` |
   | `vram_mb`, `vram_mb_by_gpu`, `host_ram_mb` | What must be free before a start |
   | `gpus_per_replica` (`gpus_per_replica_min`) | 0 (CPU), 1 or 2 |
   | `home_gpu_default`, `eligible_gpus_default` | Default placement |
   | `idle_ttl_s`, `priority`, `capacity`, `max_replicas` | Scheduling defaults (the manifest's `priority` is the legacy scale where lower wins) |
   | `startup_timeout_s`, `shutdown_grace_s` | Time allowed for `/load` and for a clean stop |
   | `supports_park`, `unload_exits` | Whether the process can keep weights in RAM, or exits on unload |
   | `default_op`, `ops`, `job_schema`, `outputs` | The operations, their JSON-schema limits and their output files |
   | `model_paths`, `downloads`, `self_check`, `installer_notes` | What the installer and `--self-check` need |

   The complete table is section 9 of the protocol document.
3. **Try it alone** with the reference client:

   ```sh
   python3 workers/dev/run_job.py --worker workers/<id> --gpu 0 --port 9451 --job '{"prompt": "..."}'
   ```

4. **Run the conformance tests**: `workers/.venv/bin/python -m pytest workers/common/tests -q`.
5. **Register it**: an entry under `pool.models.<id>` in `config.json` (even `{}` is enough when the manifest
   has every default).
6. **Give it routes**, if it is a new kind of job: request parsing in `apps/server/src/generators/kinds.ts`,
   routes in `generators/routes.ts`. An existing kind needs none.
7. **Add it to the installer's catalogue** so `moonpie-setup` can offer it (next section).

### The fake worker

`workers/dev/fake_worker.py` (manifest `workers/dev/fake_manifest.json`) plays any model in tests and
development: it speaks the whole worker protocol and needs no GPU. Point a model at it with
`pool.models.<id>.manifest`, or let it stand in for a real worker's job format with `pool.models.<id>.dev_spec`.

Its ops: `generate` (the default), `cutout`, `cpu`, `stt`, `tts`, `speak`, `prepare`, `voices`.

| Flag | Effect |
|---|---|
| `--load-seconds`, `--park-load-seconds`, `--unload-seconds` | How long a load (cold, from parked) and an unload take |
| `--fail-load <message>`, `--fail-load-times <n>` | Make loads fail: always, or only the first `n` |
| `--capacity <n>`, `--vram-mb <n>` | Override the manifest's capacity; the VRAM it reports in `/health` |
| `--exit-on-unload`, `--hard-exit` | Behave like the video worker (`/unload` ends the process); leave with `os._exit` |
| `--crash-after-jobs <n>` | Die abruptly after `n` finished jobs |
| `--valid-media` | Write small **valid** PNG, JPEG, WAV, GLB and MP4 files (chosen by the output's extension) instead of filler bytes, and answer the `thumb` and `peaks` CPU ops, so the web viewers and the server's picture checks have real files to work on |

Per job (in the spec): `duration_s`, `steps`, `fail`, `fail_at_step`, `ignore_cancel`.

**The `cutout` op** is `generate` standing in for the background-removal worker. With `--valid-media` every
`.png` it writes is RGBA with a transparent background and an opaque subject, which is what the server's
"Send to 3D" check accepts. This lets the cutout-to-3D path be tested end to end without a model
(`apps/server/test/generators/fake-cutout-to-3d.test.ts`, `workers/common/tests/test_fake_cutout.py`).

## Adding a catalogue model

The installer's model catalogue is data: `installer/catalog/*.json`. An entry tells `moonpie-setup` where to
download a model, how much VRAM and disk it needs, and which config entry to write. The format is documented in
[installer/README.md](../installer/README.md). After adding an entry, `moonpie-setup catalog` should list it and
[MODELS.md](MODELS.md) should mention it.

Regenerate the page with `node docs/gen-models.mjs` (and check it with `--check`). The installer's own tests are
`npm test -w @moonpie/installer`; its end-to-end runs and the pty driver for the wizard are in `installer/test/e2e/`.

## Documentation

| Task | Command |
|---|---|
| Regenerate the configuration reference | `node docs/gen-config-reference.mjs` (after `npm run build` of shared and server) |
| Check it is current (for CI) | `node docs/gen-config-reference.mjs --check` |
| List config keys without a description | `node docs/gen-config-reference.mjs --missing` |
| Check every relative link and anchor | `node docs/check-links.mjs` (`--json` for machine-readable output) |

[CONFIGURATION.md](CONFIGURATION.md) is generated: never edit it by hand. Its text comes from the schemas'
`.describe()` strings, and, for keys that have none, from the `DESCRIPTIONS` map in the script. When you add a
config key, give it a `.describe()`; when you add a section, add it to `SECTIONS` in the script.

Documentation rules: plain language, short sentences, commands that were actually run. Mark anything not
verified with a line that starts with "Status:". Do not describe a feature that is not in the code.

## Before you send a change

```sh
npm run typecheck
npm test
node docs/gen-config-reference.mjs --check
node docs/check-links.mjs
```

Or all of it, plus the builds, syntax checks and the worker tests: `scripts/release-check.sh --no-marker`
([The release gate](#the-release-gate)).

See [CONTRIBUTING.md](../CONTRIBUTING.md).
