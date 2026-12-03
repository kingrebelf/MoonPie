#!/usr/bin/env bash
# The release gate: build everything, type-check everything, run every suite and every reference check, and only
# when ALL of it passed record that in the "tests green" marker a deployment preflight can look for.
#
#   scripts/release-check.sh                    the whole gate (about 10 minutes; the server suite is most of it)
#   scripts/release-check.sh --list             the steps and the command behind each
#   scripts/release-check.sh --only docs        one group (build, typecheck, test, docs, lint) or one step
#   scripts/release-check.sh --skip test-server everything but that step (the marker is then NOT written)
#
# What it does and does not do:
#   * Every selected step runs even when an earlier one failed (--fail-fast stops at the first failure instead).
#   * A step's whole output goes to <log dir>/<step>.log; the terminal gets one PASS/FAIL line per step with its
#     duration (and the test counts of a suite), then a summary table.
#   * Exit code: 0 all passed, 1 something failed (or was cut short), 2 wrong usage.
#   * The marker ($MOONPIE_HOME/install/tests-green, MOONPIE_HOME defaulting to ~/moonpie-data) is the two lines
#     scripts/tree-fingerprint.sh prints: the git commit and a sha256 of the source tree. It is written only when every step ran (no --skip,
#     no --only), every step passed, and the fingerprint is the same after the run as before it (nobody edited the
#     code while it was being tested). When something failed and a marker on disk vouches for exactly this code,
#     that marker is removed: it is no longer true. --no-marker neither writes nor removes it.
#   * It never starts or stops a service, never talks to systemd, needs no network, loads no model and uses no GPU
#     (CUDA_VISIBLE_DEVICES is empty for every step; the suites drive workers/dev/fake_worker.py). The only ports
#     used are the loopback ports the suites themselves pick. MOONPIE_* variables of the caller are not passed to
#     the steps, so no suite can pick up the production data directory.
#   * The build steps rewrite apps/*/dist, packages/*/dist, installer/dist and apps/desktop/out in place. A server
#     that runs from this checkout serves those files: the script says so before it starts, and
#     `--skip build` leaves them alone (then nothing vouches for the build, and no marker is written).
#
# Optional tools: shellcheck (the step is skipped with a note when it is not installed; that does not block the
# marker).
set -euo pipefail

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FINGERPRINT="$REPO/scripts/tree-fingerprint.sh"
WORKER_PYTHON="$REPO/workers/.venv/bin/python"
STEP_TIMEOUT="${RELEASE_CHECK_STEP_TIMEOUT:-2700}" # seconds one step may take before it is killed and counted as failed
SKIP_RC=77                                         # a step answers this when an optional tool is not installed

# ---- the steps --------------------------------------------------------------------------------------------------
# add <name> <group> <command>: the command is run by bash from the repository root. Order matters: builds first
# (type checks, the docs generators and the config validator read the built packages), the long suites last.
STEP_NAMES=()
declare -A STEP_GROUP=() STEP_CMD=()
add() {
  STEP_NAMES+=("$1")
  STEP_GROUP[$1]="$2"
  STEP_CMD[$1]="$3"
}

add toolchain          lint      'check_toolchain'
add build-shared       build     'npm run build -w @moonpie/shared'
add build-harness      build     'npm run build -w @moonpie/harness'
add build-ui           build     'npm run build -w @moonpie/ui'
add build-server       build     'npm run build -w @moonpie/server'
add build-web          build     'build_web'                          # vite build into a staging dir, then merged into apps/web/dist (nothing is deleted)
add build-installer    build     'npm run build -w @moonpie/installer'
add build-desktop      build     'npm run build -w @moonpie/desktop'   # node scripts/build.mjs: bundles into out/, no packaging
add typecheck-shared   typecheck 'npm run typecheck -w @moonpie/shared'
add typecheck-harness  typecheck 'npm run typecheck -w @moonpie/harness'
add typecheck-ui       typecheck 'npm run typecheck -w @moonpie/ui'
add typecheck-server   typecheck 'npm run typecheck -w @moonpie/server'
add typecheck-web      typecheck 'npm run typecheck -w @moonpie/web'
add typecheck-desktop  typecheck 'npm run typecheck -w @moonpie/desktop'
add typecheck-installer typecheck 'npm run typecheck -w @moonpie/installer'
add sh-syntax          lint      'check_sh_syntax'
add js-syntax          lint      'check_js_syntax'
add py-syntax          lint      'check_py_syntax'
add json-syntax        lint      'check_json_syntax'
add shellcheck         lint      'check_shellcheck'
add docs-links         docs      'node docs/check-links.mjs'
add docs-config        docs      'node docs/gen-config-reference.mjs --check'
add docs-models        docs      'node docs/gen-models.mjs --check'
add docs-risk          docs      'node docs/gen-risk-table.mjs --check'
add deploy-config      docs      'check_deploy_config'               # only where a private deploy/<name>/ folder exists
add test-harness       test      'npm test -w @moonpie/harness'
add test-ui            test      'npm test -w @moonpie/ui'
add test-web           test      'npm test -w @moonpie/web'
add test-desktop       test      'npm test -w @moonpie/desktop'        # vitest unit tests only; test:e2e (Electron) is not part of the gate
add test-installer     test      'npm test -w @moonpie/installer'
add test-workers       test      "$WORKER_PYTHON -m pytest workers/common/tests -q -p no:cacheprovider"
add test-server        test      'npm test -w @moonpie/server'
# (@moonpie/shared has no test script: its schemas are exercised by the server, installer and web suites.)

# ---- step bodies that are more than one command -------------------------------------------------------------------
# They print what they checked, check everything, and answer 1 if anything was wrong.

# Files of the checkout by pattern: tracked and untracked, minus what .gitignore excludes (node_modules, dist, .venv).
repo_files() { git ls-files -co --exclude-standard -- "$@" | LC_ALL=C sort -u; }

# The web build without pulling apps/web/dist out from under a server that serves it (the web end-to-end server,
# a staging server): `vite build` empties its output directory first, so it builds into a staging directory, and
# the result is copied over apps/web/dist. index.html and studio.html are replaced; hashed assets of the previous
# build stay, so a page that is open keeps loading its chunks. (Old assets pile up until a plain `npm run build`.)
build_web() {
  local stage
  stage="$(mktemp -d "${TMPDIR:-/tmp}/moonpie-web-build.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$stage'" RETURN
  (cd apps/web && npx --no-install vite build --outDir "$stage" --emptyOutDir) || return 1
  [ -f "$stage/index.html" ] && [ -f "$stage/studio.html" ] || { echo "FAIL  the web build has no index.html or studio.html"; return 1; }
  mkdir -p apps/web/dist
  # Assets first, the pages that name them last, so no page ever points at a file that is not there yet.
  (cd "$stage" && find . -type f ! -name '*.html' ! -name '*.html.br' ! -name '*.html.gz' -print0 | cpio -0pdmu --quiet "$REPO/apps/web/dist") || return 1
  (cd "$stage" && find . -type f \( -name '*.html' -o -name '*.html.br' -o -name '*.html.gz' \) -print0 | cpio -0pdmu --quiet "$REPO/apps/web/dist") || return 1
  echo "ok    built into $stage and merged into apps/web/dist"
}

check_toolchain() {
  local bad=0 major minor version
  version="$(node --version 2>/dev/null || true)"
  if [[ "$version" =~ ^v([0-9]+)\.([0-9]+) ]]; then
    major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"
    if [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 5 ]; }; then echo "ok    node $version"; else echo "FAIL  node $version is older than 22.5 (package.json engines)"; bad=1; fi
  else
    echo "FAIL  node is not on PATH"; bad=1
  fi
  if command -v npm >/dev/null; then echo "ok    npm $(npm --version)"; else echo "FAIL  npm is not on PATH"; bad=1; fi
  if command -v git >/dev/null && git rev-parse HEAD >/dev/null 2>&1; then echo "ok    git commit $(git rev-parse --short HEAD)"; else echo "FAIL  not a git checkout with a commit: the tree fingerprint needs one"; bad=1; fi
  if [ -d node_modules/vitest ] && [ -d node_modules/typescript ]; then echo "ok    node_modules is installed"; else echo "FAIL  node_modules is missing or incomplete: run npm ci (this script does not use the network)"; bad=1; fi
  if [ -x "$WORKER_PYTHON" ] && "$WORKER_PYTHON" -c 'import pytest, httpx, starlette, uvicorn' 2>/dev/null; then
    echo "ok    $("$WORKER_PYTHON" --version) with pytest, httpx, starlette, uvicorn in workers/.venv"
  else
    echo "FAIL  workers/.venv is missing or lacks pytest, httpx, starlette or uvicorn (docs/DEVELOPMENT.md): the worker tests and the server's pool and generator tests need it"; bad=1
  fi
  if command -v ffmpeg >/dev/null; then echo "ok    ffmpeg is installed"; else echo "note  ffmpeg is not installed: tests of the picture rules that decode pixels are skipped by their suites"; fi
  [ -x "$FINGERPRINT" ] && echo "ok    $FINGERPRINT" || { echo "FAIL  $FINGERPRINT is missing or not executable"; bad=1; }
  return "$bad"
}

check_sh_syntax() {
  local bad=0 file
  while IFS= read -r file; do
    [ -f "$file" ] || continue
    if bash -n "$file"; then echo "ok    $file"; else echo "FAIL  $file"; bad=1; fi
  done < <(repo_files '*.sh')
  return "$bad"
}

check_js_syntax() {
  # Scripts no build or type check reads: the docs and deploy tools, build helpers, and the bin entries.
  local bad=0 file
  while IFS= read -r file; do
    [ -f "$file" ] || continue
    case "$file" in
      *.mjs | *.cjs) ;;
      *) head -n 1 "$file" | grep -q '^#!.*node' || continue ;; # bin/* entries: only the node ones
    esac
    if node --check "$file"; then echo "ok    $file"; else echo "FAIL  $file"; bad=1; fi
  done < <(repo_files '*.mjs' '*.cjs' 'apps/*/bin/*' 'installer/bin/*')
  return "$bad"
}

check_py_syntax() {
  # Parsed, never imported: no worker module runs, so no torch, no CUDA and no model can be touched.
  repo_files 'workers/*.py' 'sensors/*.py' | "$WORKER_PYTHON" -c '
import ast, sys
bad = 0
for name in sys.stdin.read().splitlines():
    try:
        with open(name, "rb") as fh:
            ast.parse(fh.read(), name)
        print("ok   ", name)
    except FileNotFoundError:
        continue
    except SyntaxError as exc:
        bad = 1
        print("FAIL ", name, exc)
sys.exit(bad)'
}

check_json_syntax() {
  # Hand-written JSON that code or people read at run time: worker manifests, the installer catalogue and examples,
  # the deploy files. (tsconfig files may hold comments and are read by tsc in the type checks.)
  repo_files 'workers/*.json' 'installer/catalog/*.json' 'installer/examples/*.json' 'deploy/*.json' 'package.json' '*/*/package.json' 'installer/package.json' | node -e '
const { existsSync, readFileSync } = require("node:fs");
let bad = 0;
for (const name of readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  if (!existsSync(name)) continue;
  try { JSON.parse(readFileSync(name, "utf8")); console.log("ok   ", name); }
  catch (error) { bad = 1; console.log("FAIL ", name, error.message); }
}
process.exit(bad);'
}

# An owner may keep a private deployment folder in the checkout (deploy/<name>/, gitignored, never in a public clone)
# with validate-config.mjs and config.production.json; each one found is validated. None: skipped with a note.
check_deploy_config() {
  local dir found=0 bad=0
  for dir in "$REPO"/deploy/*/; do
    [ -f "$dir/validate-config.mjs" ] && [ -f "$dir/config.production.json" ] || continue
    found=1
    echo "+ node ${dir#"$REPO"/}validate-config.mjs ${dir#"$REPO"/}config.production.json"
    node "$dir/validate-config.mjs" "$dir/config.production.json" || bad=1
  done
  if [ "$found" -eq 0 ]; then
    echo "no private deployment folder with a production config (deploy/<name>/config.production.json): skipped"
    return "$SKIP_RC"
  fi
  return "$bad"
}

check_shellcheck() {
  if ! command -v shellcheck >/dev/null; then
    echo "shellcheck is not installed: skipped (bash -n still checked the syntax in sh-syntax)"
    return "$SKIP_RC"
  fi
  local files=()
  mapfile -t files < <(repo_files '*.sh')
  # Errors only: the gate is about scripts that are wrong, not about style.
  shellcheck --severity=error --external-sources "${files[@]}"
}

# ---- internal mode: run the body of one step (the gate calls itself, so a step can be timed out as one group) ------
if [ "${1:-}" = "--run-step" ]; then
  name="${2:?step name}"
  [ -n "${STEP_CMD[$name]:-}" ] || { echo "unknown step: $name" >&2; exit 2; }
  cd "$REPO"
  for var in "${!MOONPIE_@}"; do unset "$var"; done
  export CUDA_VISIBLE_DEVICES='' NO_COLOR=1 FORCE_COLOR=0 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
  echo "+ ${STEP_CMD[$name]}"
  eval "${STEP_CMD[$name]}"
  exit $?
fi

# ---- options ------------------------------------------------------------------------------------------------------
usage() {
  cat <<EOF
Usage: scripts/release-check.sh [options]

Builds, type-checks and tests the whole checkout, runs the docs and deploy checks, and on full success writes the
"tests green" marker a deployment preflight can check (two lines: git commit, source tree fingerprint).

  --list              print the steps (name, group, command) and exit
  --only <step>       run only this step or group; repeatable, commas allowed. The marker is NOT written.
  --skip <step>       leave this step or group out; repeatable, commas allowed. The marker is NOT written.
  --no-marker         run everything but neither write nor remove the marker
  --keep-going        run every step even after a failure (the default)
  --fail-fast         stop at the first failed step (the rest is reported as not run)
  --log-dir <dir>     where the step logs go (default: a new directory under \${TMPDIR:-/tmp})
  -h, --help          this text

Groups: build, typecheck, test, docs, lint.   Marker: $(marker_path)
Environment: MOONPIE_HOME (where the marker lives), RELEASE_CHECK_STEP_TIMEOUT (seconds per step, default 2700).
Exit code: 0 everything passed, 1 something failed, 2 wrong usage.
EOF
}

# The marker file: <MOONPIE_HOME>/install/tests-green, MOONPIE_HOME defaulting to ~/moonpie-data.
marker_path() {
  printf '%s\n' "${MOONPIE_HOME:-$HOME/moonpie-data}/install/tests-green"
}

list_steps() {
  local name
  printf '%-20s %-10s %s\n' STEP GROUP COMMAND
  for name in "${STEP_NAMES[@]}"; do printf '%-20s %-10s %s\n' "$name" "${STEP_GROUP[$name]}" "${STEP_CMD[$name]/#$REPO\//}"; done
}

die_usage() {
  echo "release-check: $1" >&2
  echo "Try: scripts/release-check.sh --help   (or --list for the step names)" >&2
  exit 2
}

# Expand "a,b" where each item is a step or a group into step names, one per line.
expand() {
  local item name found
  local -a items=()
  IFS=',' read -r -a items <<<"$1"
  for item in "${items[@]}"; do
    [ -n "$item" ] || continue
    found=0
    for name in "${STEP_NAMES[@]}"; do
      if [ "$name" = "$item" ] || [ "${STEP_GROUP[$name]}" = "$item" ]; then echo "$name"; found=1; fi
    done
    [ "$found" -eq 1 ] || die_usage "unknown step or group: $item"
  done
}

declare -A ONLY=() SKIP=()
WRITE_MARKER=1
FAIL_FAST=0
LOG_DIR=''
while [ $# -gt 0 ]; do
  case "$1" in
    --list) list_steps; exit 0 ;;
    -h | --help) usage; exit 0 ;;
    --only | --skip)
      [ $# -ge 2 ] || die_usage "$1 needs a step or group name"
      picked="$(expand "$2")" || exit 2
      while IFS= read -r name; do
        [ -n "$name" ] || continue
        if [ "$1" = "--only" ]; then ONLY[$name]=1; else SKIP[$name]=1; fi
      done <<<"$picked"
      shift 2 ;;
    --only=* | --skip=*)
      set -- "${1%%=*}" "${1#*=}" "${@:2}" ;;
    --no-marker) WRITE_MARKER=0; shift ;;
    --keep-going) FAIL_FAST=0; shift ;;
    --fail-fast) FAIL_FAST=1; shift ;;
    --log-dir)
      [ $# -ge 2 ] || die_usage "--log-dir needs a directory"
      LOG_DIR="$2"; shift 2 ;;
    --log-dir=*) LOG_DIR="${1#*=}"; shift ;;
    *) die_usage "unknown option: $1" ;;
  esac
done

SELECTED=()
SKIPPED=()
for name in "${STEP_NAMES[@]}"; do
  if [ "${#ONLY[@]}" -gt 0 ] && [ -z "${ONLY[$name]:-}" ]; then continue; fi
  if [ -n "${SKIP[$name]:-}" ]; then SKIPPED+=("$name"); continue; fi
  SELECTED+=("$name")
done
[ "${#SELECTED[@]}" -gt 0 ] || die_usage "nothing to run: every selected step is skipped"
PARTIAL=''
if [ "${#ONLY[@]}" -gt 0 ]; then PARTIAL="--only was given (${#SELECTED[@]} of ${#STEP_NAMES[@]} steps ran)"; fi
if [ "${#SKIPPED[@]}" -gt 0 ]; then PARTIAL="${PARTIAL:+$PARTIAL; }skipped: ${SKIPPED[*]}"; fi

# ---- running ------------------------------------------------------------------------------------------------------
cd "$REPO"
if [ -n "$LOG_DIR" ]; then mkdir -p "$LOG_DIR"; LOG_DIR="$(cd "$LOG_DIR" && pwd)"; else LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/moonpie-release-check.XXXXXX")"; fi
MARKER="$(marker_path)"

now_ms() { local t="${EPOCHREALTIME:-$(date +%s).000000}"; t="${t/[.,]/}"; echo "$((t / 1000))"; }
seconds() { printf '%d.%d' "$(($1 / 1000))" "$((($1 % 1000) / 100))"; }
fingerprint() { "$FINGERPRINT" 2>/dev/null; }

# Counts of a suite, or the reason of a failure: one short phrase taken from the step's log.
detail_of() { # detail_of <log> <result>
  local log="$1" result="$2" line=''
  local strip='s/\x1b\[[0-9;]*[A-Za-z]//g'
  # vitest: " Tests  2 failed | 61 passed (63)"; several workspaces never share a log, so the last one is the one.
  line="$(sed -e "$strip" "$log" | grep -E '^[[:space:]]*Tests[[:space:]]+[0-9]' | tail -n 1 | sed -E 's/^[[:space:]]*Tests[[:space:]]+//; s/[[:space:]]+/ /g' || true)"
  # pytest -q: "1 failed, 83 passed in 46.28s"
  [ -n "$line" ] || line="$(sed -e "$strip" "$log" | grep -E '^=*[[:space:]]*[0-9]+ (passed|failed|error|errors|skipped)[^=]* in [0-9.]+s' | tail -n 1 | sed -E 's/^=+[[:space:]]*//; s/[[:space:]]*=+$//' || true)"
  if [ -z "$line" ] && [ "$result" != PASS ]; then
    line="$(sed -e "$strip" "$log" | grep -v '^[[:space:]]*$' | tail -n 1 | cut -c1-110 || true)"
  fi
  printf '%s' "$line"
}

CHILD=''
INTERRUPTED=0
on_signal() {
  INTERRUPTED=1
  if [ -n "$CHILD" ]; then kill -TERM "$CHILD" 2>/dev/null || true; fi
}
trap on_signal INT TERM

declare -A RESULT=() DURATION=() DETAIL=()
FAILED=0
STOPPED=0

echo "Moon-Pie release check: ${#SELECTED[@]} step(s), logs in $LOG_DIR"
BEFORE="$(fingerprint || true)"
if [ -n "$BEFORE" ]; then echo "code: commit $(sed -n 1p <<<"$BEFORE" | cut -c1-12), tree $(sed -n 2p <<<"$BEFORE" | cut -c1-12)"; else echo "code: no fingerprint ($FINGERPRINT failed): the marker cannot be written"; fi
for name in "${SELECTED[@]}"; do
  if [ "${STEP_GROUP[$name]}" = build ]; then
    # Read-only look at the process table; nothing is signalled.
    live="$(pgrep -fc "$REPO/apps/server/(dist/index\.js|bin/moonpie-server)|^node apps/server/bin/moonpie-server" 2>/dev/null || true)"
    if [ "${live:-0}" -gt 0 ]; then echo "WARN  $live moonpie-server process(es) run from this checkout: the build steps rewrite the dist files they serve"; fi
    break
  fi
done

for name in "${SELECTED[@]}"; do
  if [ "$STOPPED" -eq 1 ]; then RESULT[$name]='NOT RUN'; DURATION[$name]=0; DETAIL[$name]=''; continue; fi
  log="$LOG_DIR/$name.log"
  started="$(now_ms)"
  rc=0
  timeout -k 15 "$STEP_TIMEOUT" bash "$SELF" --run-step "$name" >"$log" 2>&1 </dev/null &
  CHILD=$!
  wait "$CHILD" || rc=$?
  # A signal interrupts `wait` before the step has gone: wait again so its output and exit are complete.
  if [ "$INTERRUPTED" -eq 1 ]; then wait "$CHILD" 2>/dev/null || true; fi
  CHILD=''
  DURATION[$name]="$(($(now_ms) - started))"
  if [ "$INTERRUPTED" -eq 1 ]; then
    RESULT[$name]=FAIL; DETAIL[$name]='interrupted'
  elif [ "$rc" -eq 0 ]; then
    RESULT[$name]=PASS; DETAIL[$name]="$(detail_of "$log" PASS)"
  elif [ "$rc" -eq "$SKIP_RC" ]; then
    RESULT[$name]=SKIP; DETAIL[$name]="$(grep -v '^+ ' "$log" | head -n 1 | cut -c1-110 || true)"
  elif [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    RESULT[$name]=FAIL; DETAIL[$name]="timed out after ${STEP_TIMEOUT}s"
  else
    RESULT[$name]=FAIL; DETAIL[$name]="$(detail_of "$log" FAIL)"
  fi
  if [ "${RESULT[$name]}" = FAIL ]; then FAILED=$((FAILED + 1)); fi
  printf '%-5s %-20s %8ss  %s\n' "${RESULT[$name]}" "$name" "$(seconds "${DURATION[$name]}")" "${DETAIL[$name]}"
  if [ "${RESULT[$name]}" = FAIL ]; then echo "      log: $log"; fi
  if [ "$INTERRUPTED" -eq 1 ] || { [ "$FAIL_FAST" -eq 1 ] && [ "${RESULT[$name]}" = FAIL ]; }; then STOPPED=1; fi
done
trap - INT TERM

# ---- summary ------------------------------------------------------------------------------------------------------
total=0
passed=0
optional=0
not_run=0
echo
echo "Summary"
printf '  %-20s %-8s %9s  %s\n' STEP RESULT TIME DETAIL
for name in "${STEP_NAMES[@]}"; do
  if [ -n "${RESULT[$name]:-}" ]; then
    printf '  %-20s %-8s %8ss  %s\n' "$name" "${RESULT[$name]}" "$(seconds "${DURATION[$name]}")" "${DETAIL[$name]}"
    total=$((total + DURATION[$name]))
    case "${RESULT[$name]}" in PASS) passed=$((passed + 1)) ;; SKIP) optional=$((optional + 1)) ;; 'NOT RUN') not_run=$((not_run + 1)) ;; esac
  elif [ -n "${SKIP[$name]:-}" ]; then
    printf '  %-20s %-8s %9s  %s\n' "$name" SKIPPED - 'left out with --skip'
  fi
done
echo "  $passed passed, $FAILED failed, $optional skipped (optional tool missing), ${#SKIPPED[@]} left out with --skip, $not_run not run; $(seconds "$total")s; logs in $LOG_DIR"

# ---- the marker ---------------------------------------------------------------------------------------------------
AFTER="$(fingerprint || true)"
echo
if [ "$FAILED" -gt 0 ] || [ "$not_run" -gt 0 ]; then
  detail="$FAILED step(s) failed"; if [ "$not_run" -gt 0 ]; then detail="$detail, $not_run not run"; fi
  echo "RESULT: FAILED ($detail)."
  if [ "$WRITE_MARKER" -eq 0 ]; then
    echo "Marker: left as it is (--no-marker)."
  elif [ -f "$MARKER" ] && [ -n "$AFTER" ] && [ "$(cat "$MARKER")" = "$AFTER" ]; then
    # It says "tests were green for exactly this code", and they just were not.
    rm -f "$MARKER"
    echo "Marker: $MARKER vouched for exactly this code and was removed."
  else
    echo "Marker: not written."
  fi
  exit 1
fi

echo "RESULT: every step that ran passed."
if [ "$WRITE_MARKER" -eq 0 ]; then
  echo "Marker: not written (--no-marker)."
elif [ -n "$PARTIAL" ]; then
  echo "Marker: NOT written, because this was not the whole gate: $PARTIAL."
elif [ -z "$BEFORE" ] || [ -z "$AFTER" ]; then
  echo "Marker: NOT written: $FINGERPRINT could not fingerprint the tree (is this a git checkout with a commit?)." >&2
  exit 1
elif [ "$BEFORE" != "$AFTER" ]; then
  echo "Marker: NOT written: the code changed while the gate ran (tree $(sed -n 2p <<<"$BEFORE" | cut -c1-12) before, $(sed -n 2p <<<"$AFTER" | cut -c1-12) after), so this run does not describe it. Run the gate again on a tree nobody is editing." >&2
  exit 1
else
  mkdir -p "$(dirname "$MARKER")"
  printf '%s\n' "$AFTER" >"$MARKER.tmp.$$"
  mv -f "$MARKER.tmp.$$" "$MARKER"
  echo "Marker: written to $MARKER (commit $(sed -n 1p "$MARKER" | cut -c1-12), tree $(sed -n 2p "$MARKER" | cut -c1-12))."
fi
exit 0
