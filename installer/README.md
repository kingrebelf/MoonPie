# @moonpie/installer

The guided installer: `../install.sh` (bootstrap) and `moonpie-setup` (the wizard and its companion commands).
User-facing instructions are in [docs/INSTALL.md](../docs/INSTALL.md); this file is for people changing the installer.

```
install.sh              (repo root) checks the machine, installs Node.js and llama.cpp if missing, builds, starts the wizard
bin/moonpie-setup       entry point; runs dist/cli.js
catalog/llm.json        language models: files, sizes, hashes, licences
catalog/generators.json image, 3D, sound, video, avatar, voice: licence, fit, environment recipe (the rest comes from the worker manifest)
examples/               answers files
src/hardware.ts         read-only machine scan (nvidia-smi, /proc)
src/catalog.ts          catalogue schema, loading, "does it fit here"
src/plan.ts             GPU home proposal and LLM tuning (pure)
src/answers.ts          the answers file schema (everything the wizard asks; no secrets)
src/config.ts           answers + catalogue + machine -> config.json, downloads, links, environments
src/download.ts         resumable, verified, parallel-limited downloads
src/units.ts            systemd unit rendering from ../deploy/systemd, diff against installed units
src/network.ts          open sockets, sshd setting, ufw profile, tunnel table, proxy snippets
src/security.ts         password strength
src/apply.ts            carries a resolved install out; the smoke test
src/wizard.ts           the interactive wizard (@clack/prompts)
src/commands.ts         doctor, upgrade, uninstall, catalogue listing
src/cli.ts              argument parsing and command dispatch
src/steps/desktop.ts    the "Desktop app" step: the GitHub release of this version (SHA256SUMS-checked; a token for a
                        private repo, kept in secrets/github-token), or a local Linux build, into <home>/downloads/desktop
src/steps/network.ts    LAN addresses and QR, the "reach it from the internet" question, probes, the automated
                        Cloudflare tunnel (login, create, config.yml, route dns), proxy files, config patching
src/steps/network-command.ts  `moonpie-setup network` (guided, --check, --explain), `update-desktop`, post-install hooks
test/                   unit tests (vitest)
test/e2e/               the pty driver for the wizard, and transcripts of real runs
```

## How it fits together

```
answers (wizard or --config file)  ─┐
catalogue + worker manifests       ─┼─► resolveInstall() ─► { plan, config.json, downloads, links, envs, warnings }
machine scan                       ─┘                              │
                                                                   ▼
                                                            applyInstall()  (or a dry run that only prints)
```

`resolveInstall` (`src/config.ts`) is the one place where a config is produced. The wizard, the unattended install,
`add-model` and `doctor` all call it, so the terminal path and the answers-file path cannot write different files.
The config is checked against the real `ConfigSchema` from `@moonpie/shared` before anything is written.

The browser path is the same path with one step moved: choose "Continue in the browser" at the owner step and the
installer writes `config.json`, starts the server and prints the address and the one-time setup token (the wizard
shows the token; an unattended run names the file, `secrets/setup-token`, so the token does not land in a log). The
web UI's setup screens then create the owner through `/api/setup/*`, sending the token as `X-MoonPie-Setup-Token`:
the server asks every caller for it, a browser on the machine itself included. The installer never calls
`/api/setup/*`; its own owner step uses `moonpie-server create-owner`, which writes the database directly.

## Rules the installer keeps

- **Look first, change last.** Everything is planned, shown in a review, and applied only after a yes.
- **Idempotent.** A second run changes nothing that is already right: existing links, a current `config.json`, an
  existing owner and an already created first key are left alone. A changed `config.json` is kept beside the new
  one as `config.json.before-setup-<time>`.
- **Never destructive.** Existing files are never overwritten by a link. "Use existing files" makes symbolic links.
  `uninstall` deletes weights, outputs and projects only after a typed phrase, never with `--yes`, and never follows
  links.
- **Nothing privileged without consent.** Unit installation, `loginctl enable-linger`, the firewall profile and the
  sensors helper are shown as commands and run only when the answers say so and (interactively) after a
  confirmation. `--yes` alone never does any of them.
- **No secrets in files it shares.** The answers file holds none. The owner password, tunnel token, Hugging Face
  token and SMTP password come from the terminal, from environment variables (`MOONPIE_OWNER_PASSWORD`,
  `MOONPIE_TUNNEL_TOKEN`, `HF_TOKEN`, `MOONPIE_SMTP_PASSWORD`) or from files the answers name; tokens end up only in
  `<MOONPIE_HOME>/secrets/` (mode 0600; the SMTP password sealed with the master key, by `moonpie-server mail-password`).
- **A password someone else chose is changed at first sign-in.** In the wizard the owner types a password (theirs:
  kept) or has one generated (shown once; the owner must choose their own at first sign-in). A password from
  `MOONPIE_OWNER_PASSWORD` or `security.owner_password_file` counts as handed over: `create-owner` runs with
  `--must-change-password` unless `security.owner_must_change_password` is `false`. Such an owner sets up two-factor
  sign-in in the browser after choosing their password, not in the terminal.
- **Outgoing mail is optional.** Step 7 (or the `mail` block of the answers file) fills `settings.mail` from a preset
  (`gmail`: smtp.gmail.com:587 STARTTLS with an app password; `microsoft365`: smtp.office365.com:587 STARTTLS, SMTP
  AUTH enabled for the mailbox; `generic`: host, port and encryption asked). With it the owner can add a recovery
  email; without it a lost password is reset on the machine with `moonpie-server reset-password`. `mail.test_to`
  sends a test message at the end; a failed test is a warning, not a failed install.
- **The directory on the command line wins.** `--home` overrides the path recorded in a saved answers file, so a
  copied or moved data directory is never confused with the original.

## The catalogue

The files in `catalog/` are data. Adding or changing a model is a JSON edit; the schema in `src/catalog.ts`
rejects a malformed entry when the installer starts, and `test/catalog.test.ts` checks the invariants.
Regenerate the user page afterwards: `node docs/gen-models.mjs`.

### `llm.json`

| Field | Meaning |
|---|---|
| `id` | Public model id in the API (`models.llm[].id`) |
| `title`, `summary` | Shown in the wizard and in docs/MODELS.md |
| `license.name`, `license.commercial_use` (`yes` \| `restricted` \| `check` \| `no`), `license.note` | Licence line and a plain-words note |
| `default_choice` | `install` or `skip`: what the wizard preselects when the model fits |
| `llm.aliases` | Other names clients may send |
| `llm.default` | Exactly one entry is the default model |
| `llm.ctx_train` | Context the model supports |
| `llm.vram_per_1k_ctx_mb`, `llm.vram_overhead_mb` | Estimates the tuning uses: KV cache per 1,000 context tokens, and fixed overhead |
| `llm.extra_args` | Extra `llama-server` arguments |
| `variants[]` | One per quantisation: `id`, `label`, `recommended` (exactly one), `min_gpu_vram_mb`, and `file` |
| `extras[]` | Optional files: `id` is `mmproj` (vision projector) or `mtp` (draft head for `--spec-type draft-mtp`), with `vram_mb` and `file` |
| `file` | `repo`, `revision` (a commit, never a branch), `path`, `size_bytes`, `sha256` |
| `detect[]` | Where the file may already be: `{ "variant" \| "extra": id, "paths": [...] }`. `~` and `{models}` are expanded |

Take `path`, `size_bytes` and `sha256` from the Hugging Face API (`lfs.oid` is the sha256):

```sh
curl -s https://huggingface.co/api/models/unsloth/Qwen3.8-27B-GGUF/tree/main | jq -r '.[] | "\(.path) \(.size) \(.lfs.oid // "")"'
curl -s https://huggingface.co/api/models/unsloth/Qwen3.8-27B-GGUF | jq -r .sha
```

### `generators.json`

A generator entry names a worker. VRAM, RAM, the pinned download list with hashes, the Python version and the
installer notes are read from `workers/<worker>/manifest.json`, which the worker's author maintains.

| Field | Meaning |
|---|---|
| `id`, `worker` | Catalogue id and the worker directory (`workers/<worker>/manifest.json` must exist) |
| `group` | `image`, `3d`, `sound`, `video` or `avatar`: models of one group share a home GPU |
| `title`, `summary`, `license`, `default_choice` | As for LLMs. For generators the wizard's suggestion also depends on the hardware and the licence (`src/models.ts`: no fit, a two-GPU model without a pair besides the LLM's card, or a non-commercial licence means off) |
| `min_gpu_vram_mb` | Smallest GPU the model is placed on (the manifest's `vram_mb` is the comfortable figure) |
| `min_host_ram_mb`, `gpus` | RAM floor; `2` for a model that uses a GPU pair |
| `gated_repos` | Hugging Face repositories that need an accepted licence and a token |
| `optional_downloads` | Repositories of the manifest that are only fetched on request |
| `also_needs` | Other catalogue ids this one depends on. The wizard and `add-model` add them; an answers file that skips one explicitly is refused |
| `includes` | Pool models that come with this one and are never chosen alone: `{id, manifest, summary}` (3D: `3d-post`, `manifest.post.json`). Registered whenever this one is; their host RAM is added to its figure |
| `env` | The environment recipe: `name`, `tool` (`uv` \| `micromamba`), `python`, `requirements`, `torch_index`, `sources[]` (git checkouts with `commit`, `dest`, optional `editable`), `extra_envs[]`, and `special[]` (the cases a person must know about) |
| `env_set` | Variables set when the installer builds the environment itself |
| `env_set_unless_gpu_name` | Variables set unless a GPU name matches (the image worker's V100 check) |
| `path_env` | Worker variables that name directories outside the runtime root; `{root}` is filled in |
| `built_artifacts` | Files the worker builds on first load (the video fp8 experts). While they are missing the load time-out is raised and the build sources are downloaded |
| `detect_env`, `detect_tools` | Where an existing environment or tool may be |

Worker manifests name no machine's paths: they use the roots `${MOONPIE_RUNTIME}` (environments, sources, local
weights, tools), `${MOONPIE_HF_HOME}` (Hugging Face cache), `${MOONPIE_TORCH_HOME}`, `${MOONPIE_VIDEO_SOURCE}` and
`${MOONPIE_IMAGE_TORCH_SITE}` (`src/worker-paths.ts`; the server resolves the same table in
`apps/server/src/pool/worker-paths.ts`: `pool.paths` in config.json, the environment, `workers/paths.local.json`,
then defaults under `MOONPIE_HOME`). `legacy_root` and `legacy_hf_home` at the top are the placeholders
`${MOONPIE_RUNTIME}` / `${MOONPIE_HF_HOME}`; the installer rewrites them to the new layout
(`pool.models.<id>.spawn` in `config.json`), so a manifest never has to change for a new machine.

**Pointing a new install at an existing one.** Put the directories of the existing environments and weights into
`workers/paths.local.json` (gitignored; `workers/paths.example.json` shows the keys), or set
`MOONPIE_EXISTING_RUNTIME` / `MOONPIE_EXISTING_HF_HOME` while running the installer. The wizard then finds the
environments there and offers to reuse them (with `runtime.root` / `runtime.hf_home` set to those directories in
the answers, nothing is downloaded or rebuilt).

## The answers file

`src/answers.ts` is the schema, with a description on the fields that need one. `moonpie-setup` saves the answers
of every install to `<MOONPIE_HOME>/install/answers.json`; that file, edited or not, is valid input for
`--config`. [examples/answers.existing-install.json](examples/answers.existing-install.json) is the shape used for the
end-to-end test on a 4 x V100 server that already had every environment and model file (`runtime.root`,
`runtime.hf_home` and the LLM paths point at the existing files).

## Tests

```sh
npm run build -w @moonpie/shared -w @moonpie/installer
npm test -w @moonpie/installer          # 63 tests, about 4 s, no GPU, no network
npm run typecheck -w @moonpie/installer
```

| File | Covers |
|---|---|
| `test/plan.test.ts` | GPU homes and LLM tuning on synthetic machines: no GPU, 1 x 8 GB, 1 x 24 GB, 2 x 24 GB, 4 x 32 GB, 8 x 80 GB; invariants on all of them; user overrides; external reservations |
| `test/catalog.test.ts` | Catalogue data (every entry backed by a manifest, pinned hashes, one default), fit logic, variant choice, detection of files on disk |
| `test/config.test.ts` | Generated config against the real `ConfigSchema`, and against the server's `PoolConfigSchema` / `MonitorConfigSchema` when the server is built; path relocation; downloads; existing files; answers round trip; "the directory given wins" |
| `test/units.test.ts` | Unit rendering, hardening lines, refusal of unsafe paths, diff, `systemd-analyze verify` (read-only) |
| `test/download.test.ts` | A local HTTP fixture: resume with `Range`, dropped connections, sha256 and size checks, gated repositories, token scoping, the concurrency limit |
| `test/desktop.test.ts` | The release fetch against a local imitation of the GitHub API: public, private with and without a token, checksum mismatch, missing release; the token prompt (stored 0600, never printed); the local build fallback; `web.downloads_dir` in the config |
| `test/network-step.test.ts` | The network rules with fake DNS/HTTP/cloudflared/Tailscale; cloudflared, Caddy and nginx configs; the automated tunnel with a fake `cloudflared`; config patching; the network settings the install writes |
| `test/misc.test.ts` | nvidia-smi / os-release / meminfo parsing, open sockets, sshd setting, ufw profile, tunnel table, password strength |

### End-to-end runs (`test/e2e/`)

These were run on a 4 x V100 server that was already in production, in **rehearsal mode** (`--rehearsal`: the plan is made for the real
hardware, but `pool.simulate` is on and managed LLMs are disabled, so nothing is loaded on a GPU), into a throwaway
data directory, with test ports 7790 to 7793. User names and machine paths in the transcripts are redacted
(`/home/alice`, `/srv/ai`).

| File | What it is |
|---|---|
| `dry-run.txt` | `moonpie-setup --config answers.json --rehearsal --dry-run`: the review and every "would ..." line; nothing written |
| `install.txt` | The same without `--dry-run`: links to the existing GGUF files, existing worker environments detected, config written, owner and key created, server started, smoke test (health, model list, a chat completion through the external dev model, the pool snapshot) |
| `install-rerun.txt` | A second run: everything already in place |
| `doctor.txt` | `moonpie-setup doctor` on the result |
| `generated-config.json`, `generated-moonpie-server.service` | What the run wrote |
| `drive-wizard.py`, `wizard-transcript.txt` | The interactive wizard driven through a pty, prompt by prompt, including the owner password, TOTP enrolment with the QR code, apply and smoke test |

To repeat the pty run: `python3 installer/test/e2e/drive-wizard.py installer/bin/moonpie-setup /tmp/moonpie-wizard-test 7792 /tmp/wizard-transcript.txt`.

## Not done, or not verified

- Downloads and environment builds were not run for real on the machine this was written on (everything it needs
  is already there, and the box is in production). The downloader is tested against a local HTTP fixture; file
  names, sizes and hashes of the LLM files were read from the Hugging Face API on 2026-11-23. Environment build
  commands are generated from the worker notes and have not been executed end to end.
- Unit installation, the firewall profile and the sensors helper were rendered and shown, never applied.
- The source-tree commits of TRELLIS.2, CuMesh, FlexGEMM and MOSS-TTS are not pinned in the worker manifests, so
  the catalogue cannot pin them either (`"commit": null`).
- The LLM VRAM model (weights + overhead + 80 MB per 1,000 context tokens) is an estimate, not a measurement.
- A fresh-machine install of the 3D worker still needs hand work the installer only describes: the CUDA
  extensions, Blender, and the edited `pipeline.json` (see docs/MODELS.md, "3d").
