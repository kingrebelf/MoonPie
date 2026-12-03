#!/usr/bin/env bash
# Moon-Pie bootstrap.
#
# Checks this machine, tells you plainly what is missing and how to get it, builds the workspace, then starts the
# guided wizard (moonpie-setup). It is safe to run again: every step looks first and only does what is left.
#
#   ./install.sh               look, ask, build, start the wizard
#   ./install.sh --dry-run     look and report; change nothing
#   ./install.sh --yes         do not ask (takes the safe default for every question; never runs sudo)
#   ./install.sh --no-wizard   stop after the build
#   ./install.sh --build-llama build llama.cpp with CUDA without asking (pinned ref, see below)
#   ./install.sh --log FILE    where the log goes (default: ./install.log)
#   ./install.sh -- <args>     pass the rest to moonpie-setup (for example: -- --config answers.json --yes)
#
# What it never does: install system packages, run sudo, pipe a download into a shell, touch systemd, the firewall
# or SSH, or delete anything. Where a system package is missing it prints the command for you to run.

set -u
set -o pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="$REPO/install.log"
DRY_RUN=0
ASSUME_YES=0
RUN_WIZARD=1
BUILD_LLAMA=ask
WIZARD_ARGS=()

# llama.cpp: where the source comes from and which revision is built. The default is the commit of upstream tag
# b10488, the tag the server was verified against (the verified binary was build 10507, 19 commits later, from a
# branch that is not upstream). A commit, not the tag name: a tag can be moved, a commit cannot.
LLAMA_CPP_REPO="${LLAMA_CPP_REPO:-https://github.com/ggml-org/llama.cpp.git}"
LLAMA_CPP_REF="${LLAMA_CPP_REF:-9d77fa17254e1dee4b9e92504c91611a60b1359f}" # tag b10488
LLAMA_CPP_DIR="${LLAMA_CPP_DIR:-$HOME/llama.cpp}"

NODE_MIN_MAJOR=22
NODE_MIN_MINOR=5

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --no-wizard) RUN_WIZARD=0 ;;
    --build-llama) BUILD_LLAMA=yes ;;
    --no-build-llama) BUILD_LLAMA=no ;;
    --log) shift; LOG="${1:?--log needs a file}" ;;
    --help|-h) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --) shift; WIZARD_ARGS=("$@"); break ;;
    *) echo "install.sh: unknown option $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

if [ "$DRY_RUN" -eq 1 ]; then LOG=/dev/null; fi
if [ "$LOG" != /dev/null ]; then : >>"$LOG" 2>/dev/null || { echo "install.sh: cannot write the log $LOG" >&2; exit 2; }; fi

# ---- output helpers ----------------------------------------------------------------------------------------------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; D=$'\033[2m'; N=$'\033[0m'; else B=; G=; Y=; R=; D=; N=; fi
PROBLEMS=0
WARNINGS=0
TODO=()
log()  { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG"; }
say()  { printf '%s\n' "$*"; log "$*"; }
head_() { printf '\n%s%s%s\n' "$B" "$*" "$N"; log "== $*"; }
ok()   { printf '  %sok%s    %s\n' "$G" "$N" "$*"; log "ok    $*"; }
warn() { printf '  %swarn%s  %s\n' "$Y" "$N" "$*"; log "warn  $*"; WARNINGS=$((WARNINGS + 1)); }
bad()  { printf '  %sFAIL%s  %s\n' "$R" "$N" "$*"; log "FAIL  $*"; PROBLEMS=$((PROBLEMS + 1)); }
hint() { printf '        %s%s%s\n' "$D" "$*" "$N"; log "      $*"; }
todo() { TODO+=("$*"); }
have() { command -v "$1" >/dev/null 2>&1; }

# ask "question" default(y|n): 0 = yes. --yes and --dry-run never ask: they take the default.
ask() {
  local question="$1" default="${2:-n}" answer
  if [ "$ASSUME_YES" -eq 1 ] || [ "$DRY_RUN" -eq 1 ] || [ ! -t 0 ]; then
    log "ask (not interactive, default $default): $question"
    [ "$default" = y ]; return
  fi
  if [ "$default" = y ]; then printf '  %s [Y/n] ' "$question"; else printf '  %s [y/N] ' "$question"; fi
  read -r answer || answer=""
  log "ask: $question -> ${answer:-<default $default>}"
  case "${answer:-$default}" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# run "what it does" command...: shows the command; runs it unless --dry-run. Output goes to the log.
run() {
  local what="$1"; shift
  if [ "$DRY_RUN" -eq 1 ]; then printf '  %swould run%s  %s\n' "$D" "$N" "$*"; return 0; fi
  printf '  %s...%s   %s %s(%s)%s\n' "$D" "$N" "$what" "$D" "$*" "$N"
  log "run: $*"
  if "$@" >>"$LOG" 2>&1; then return 0; fi
  bad "$what failed; the last lines of $LOG:"
  tail -n 12 "$LOG" | sed 's/^/        /'
  return 1
}

say "${B}Moon-Pie bootstrap${N}  (repository: $REPO)"
[ "$DRY_RUN" -eq 1 ] && say "${Y}Dry run: nothing will be changed.${N}"
[ "$LOG" != /dev/null ] && say "${D}Log: $LOG${N}"

if [ "$(id -u)" -eq 0 ]; then
  warn "running as root. Moon-Pie should run as an ordinary user; the wizard can set up a dedicated one."
fi

# ---- operating system ---------------------------------------------------------------------------------------------
head_ "Operating system"
OS_ID=unknown; OS_LIKE=; OS_NAME=unknown
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  OS_ID="$(. /etc/os-release; printf '%s' "${ID:-unknown}")"
  OS_LIKE="$(. /etc/os-release; printf '%s' "${ID_LIKE:-}")"
  OS_NAME="$(. /etc/os-release; printf '%s' "${PRETTY_NAME:-$OS_ID}")"
fi
APT=0
case " $OS_ID $OS_LIKE " in *" ubuntu "*|*" debian "*) APT=1 ;; esac
if [ "$(uname -s)" != Linux ]; then
  bad "this is $(uname -s). The Moon-Pie server needs Linux (the desktop app runs on Windows, macOS and Linux: get it from your server's /downloads page)."
elif [ "$APT" -eq 1 ]; then
  ok "$OS_NAME ($(uname -m), kernel $(uname -r))"
else
  warn "$OS_NAME is not Ubuntu or Debian. Moon-Pie has only been run on Ubuntu."
  hint "It should work on any recent Linux with systemd. Package names below are for apt:"
  hint "use your distribution's names (dnf, pacman, zypper) for git, gcc, cmake, python3 and bubblewrap."
fi
[ "$(uname -m)" = x86_64 ] || warn "architecture $(uname -m): only x86_64 has been tested (CUDA wheels of the workers are x86_64)."
pkg_hint() { if [ "$APT" -eq 1 ]; then hint "sudo apt install $*"; else hint "install: $*"; fi; }

# ---- CPU, memory, disk --------------------------------------------------------------------------------------------
head_ "CPU, memory, disk"
CPU_MODEL="$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed 's/^ *//')"
THREADS="$(nproc 2>/dev/null || echo 1)"
ok "${CPU_MODEL:-unknown CPU}, $THREADS threads"
grep -qw avx2 /proc/cpuinfo 2>/dev/null || warn "the CPU has no AVX2: llama.cpp and PyTorch will be slow or will not run."
RAM_MB=$(( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0) / 1024 ))
SWAP_MB=$(( $(awk '/^SwapTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0) / 1024 ))
if [ "$RAM_MB" -lt 15000 ]; then warn "$((RAM_MB / 1024)) GB of RAM: enough for the server with an external model server (or a small CPU model), not for a local LLM (16 GB at least; 64 GB and more for image, 3D and video models)."
elif [ "$RAM_MB" -lt 60000 ]; then warn "$((RAM_MB / 1024)) GB of RAM: fine for the LLM, image and sound. Video needs about 62 GB free while loaded."
else ok "$((RAM_MB / 1024)) GB of RAM, $((SWAP_MB)) MB swap"; fi
DATA_PARENT="${MOONPIE_HOME:-$HOME/moonpie-data}"
while [ ! -d "$DATA_PARENT" ] && [ "$DATA_PARENT" != / ]; do DATA_PARENT="$(dirname "$DATA_PARENT")"; done
FREE_GB=$(( $(df -Pk "$DATA_PARENT" | awk 'NR==2 {print $4}') / 1048576 ))
if [ "$FREE_GB" -lt 30 ]; then warn "$FREE_GB GB free where the data directory would go ($DATA_PARENT). One LLM needs 17 GB; a full set of models about 150 GB."
else ok "$FREE_GB GB free under $DATA_PARENT (the default place for the data directory; the wizard lets you choose another)"; fi

# ---- NVIDIA -------------------------------------------------------------------------------------------------------
head_ "GPU"
GPU_COUNT=0
if have nvidia-smi; then
  if GPU_LIST="$(nvidia-smi --query-gpu=index,name,memory.total,driver_version --format=csv,noheader 2>/dev/null)" && [ -n "$GPU_LIST" ]; then
    GPU_COUNT="$(printf '%s\n' "$GPU_LIST" | wc -l)"
    printf '%s\n' "$GPU_LIST" | while IFS= read -r line; do ok "GPU $line"; done
    CUDA_RT="$(nvidia-smi 2>/dev/null | sed -n 's/.*CUDA Version: *\([0-9.]*\).*/\1/p' | head -n1)"
    [ -n "$CUDA_RT" ] && ok "the driver supports CUDA $CUDA_RT"
  else
    bad "nvidia-smi is installed but cannot talk to the driver (a reboot after a driver update usually fixes it)."
    hint "check: nvidia-smi; sudo dmesg | grep -i nvidia"
  fi
else
  warn "no NVIDIA driver found (nvidia-smi is missing). Without a GPU only a slow CPU-bound LLM, or external model servers, can be used."
  [ "$APT" -eq 1 ] && hint "Ubuntu: sudo ubuntu-drivers install   (then reboot)"
fi
NVCC="$(command -v nvcc 2>/dev/null || true)"
[ -z "$NVCC" ] && [ -x /usr/local/cuda/bin/nvcc ] && NVCC=/usr/local/cuda/bin/nvcc
if [ -n "$NVCC" ]; then ok "CUDA toolkit: $("$NVCC" --version 2>/dev/null | sed -n 's/.*release \([0-9.]*\).*/\1/p' | head -n1) ($NVCC)"
elif [ "$GPU_COUNT" -gt 0 ]; then
  warn "the CUDA toolkit (nvcc) was not found. It is only needed to BUILD things: llama.cpp with CUDA, and the 3D worker's extensions."
  [ "$APT" -eq 1 ] && hint "sudo apt install nvidia-cuda-toolkit      (or NVIDIA's own repository for a newer version)"
fi

# ---- Node.js ------------------------------------------------------------------------------------------------------
head_ "Node.js"
NODE_OK=0
if have node; then
  NODE_V="$(node -v 2>/dev/null | sed 's/^v//')"
  NODE_MAJOR="${NODE_V%%.*}"; NODE_REST="${NODE_V#*.}"; NODE_MINOR="${NODE_REST%%.*}"
  if [ "${NODE_MAJOR:-0}" -gt "$NODE_MIN_MAJOR" ] || { [ "${NODE_MAJOR:-0}" -eq "$NODE_MIN_MAJOR" ] && [ "${NODE_MINOR:-0}" -ge "$NODE_MIN_MINOR" ]; }; then
    ok "node $NODE_V ($(command -v node)), npm $(npm -v 2>/dev/null || echo '?')"; NODE_OK=1
  else bad "node $NODE_V is too old: Moon-Pie needs $NODE_MIN_MAJOR.$NODE_MIN_MINOR or newer (it uses the built-in SQLite)."; fi
else bad "Node.js is not installed. Moon-Pie needs $NODE_MIN_MAJOR.$NODE_MIN_MINOR or newer."; fi
if [ "$NODE_OK" -eq 0 ]; then
  hint "This script does not install Node for you. Two usual ways; read each script before you run it:"
  hint "  nvm (per user, no root):   https://github.com/nvm-sh/nvm#installing-and-updating"
  hint "                             then: nvm install 22 && nvm alias default 22"
  hint "  NodeSource (system wide):  https://github.com/nodesource/distributions#installation-instructions"
  hint "                             (adds an apt repository; then: sudo apt install nodejs)"
  hint "Or unpack the official tarball from https://nodejs.org/en/download into ~/.local/node and add its bin to PATH."
  todo "install Node.js $NODE_MIN_MAJOR.$NODE_MIN_MINOR or newer, then run ./install.sh again"
fi
have npm || { [ "$NODE_OK" -eq 1 ] && bad "npm is missing (it normally comes with Node.js)."; }

# ---- tools --------------------------------------------------------------------------------------------------------
head_ "Tools"
if have git; then ok "git $(git --version | awk '{print $3}')"; else bad "git is missing."; pkg_hint git; fi
if have python3; then
  PY_V="$(python3 -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null)"
  ok "python3 $PY_V (the model workers bring their own Python through uv or micromamba; this one runs the sensors helper and the sandbox's network relay)"
else warn "python3 is missing: the agent sandbox cannot offer network access, and the sensors helper cannot run."; pkg_hint python3; fi
MISSING_BUILD=()
for tool in gcc g++ make cmake; do have "$tool" || MISSING_BUILD+=("$tool"); done
if [ ${#MISSING_BUILD[@]} -eq 0 ]; then ok "build tools: gcc $(gcc -dumpversion), cmake $(cmake --version | awk 'NR==1 {print $3}')"
else warn "build tools missing: ${MISSING_BUILD[*]}. They are needed to build llama.cpp and the 3D worker's CUDA extensions."; pkg_hint build-essential cmake; fi

if have bwrap; then
  if bwrap --unshare-user --unshare-pid --ro-bind / / --dev /dev --proc /proc true 2>/dev/null; then ok "bubblewrap works: server-side agents can run commands in a sandbox"
  else
    warn "bubblewrap is installed but cannot create a user namespace: server-side agents will not be allowed to run commands."
    hint "Ubuntu 24.04+: the packaged AppArmor profile for bwrap allows it; check 'sysctl kernel.apparmor_restrict_unprivileged_userns'."
    hint "Other systems: sudo sysctl -w kernel.unprivileged_userns_clone=1"
  fi
else warn "bubblewrap (bwrap) is missing: server-side agents can edit files but will not be allowed to run commands."; pkg_hint bubblewrap; fi

if have cloudflared; then ok "cloudflared $(cloudflared --version 2>/dev/null | awk '{print $3}')"
else
  say "  ${D}note${N}  cloudflared is not installed. It is only needed for public access through a Cloudflare Tunnel."
  hint "Packages and instructions: https://pkg.cloudflare.com/ (apt repository) or the releases page of cloudflare/cloudflared."
fi
have ffmpeg || { say "  ${D}note${N}  ffmpeg is not installed. The sound, avatar and voice workers need it."; pkg_hint ffmpeg; }
for tool in uv micromamba; do
  have "$tool" && ok "$tool $("$tool" --version 2>/dev/null | awk '{print $NF}' | head -n1)"
done
if ! have uv && ! have micromamba; then
  say "  ${D}note${N}  neither uv nor micromamba is installed. The wizard needs one of them only to BUILD worker environments."
  hint "uv:         https://docs.astral.sh/uv/getting-started/installation/   (a single static binary)"
  hint "micromamba: https://mamba.readthedocs.io/en/latest/installation/micromamba-installation.html"
fi

# ---- llama-server -------------------------------------------------------------------------------------------------
head_ "llama-server (runs the LLM)"
LLAMA=""
for candidate in "$(command -v llama-server 2>/dev/null || true)" "$LLAMA_CPP_DIR/build/bin/llama-server" "$HOME/llama.cpp-qwen38/build/bin/llama-server" /opt/llama.cpp/build/bin/llama-server /usr/local/bin/llama-server; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then LLAMA="$candidate"; break; fi
done
if [ -n "$LLAMA" ]; then
  ok "found $LLAMA ($("$LLAMA" --version 2>&1 | sed -n 's/^version: *//p' | head -n1))"
  if have ldd && [ "$GPU_COUNT" -gt 0 ] && ! ldd "$LLAMA" 2>/dev/null | grep -qi 'cuda\|cublas'; then
    if ! ls "$(dirname "$LLAMA")"/libggml-cuda* >/dev/null 2>&1; then warn "this llama-server does not look like a CUDA build: the LLM would run on the CPU."; fi
  fi
else
  say "  ${Y}none${N}  no llama-server was found (PATH, $LLAMA_CPP_DIR, /opt/llama.cpp, /usr/local/bin)."
  LLAMA_CMDS=(
    "git clone $LLAMA_CPP_REPO $LLAMA_CPP_DIR"
    "git -C $LLAMA_CPP_DIR checkout $LLAMA_CPP_REF"
    "cmake -S $LLAMA_CPP_DIR -B $LLAMA_CPP_DIR/build -DGGML_CUDA=$([ "$GPU_COUNT" -gt 0 ] && echo ON || echo OFF) -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF"
    "cmake --build $LLAMA_CPP_DIR/build --config Release -j $THREADS --target llama-server"
  )
  hint "It can be built here from source ($LLAMA_CPP_REPO, pinned to $LLAMA_CPP_REF). This is what would run:"
  for line in "${LLAMA_CMDS[@]}"; do hint "  $line"; done
  hint "It takes 5 to 20 minutes and about 2 GB of disk. No root is needed."
  CAN_BUILD=1
  [ ${#MISSING_BUILD[@]} -eq 0 ] || CAN_BUILD=0
  have git || CAN_BUILD=0
  if [ "$GPU_COUNT" -gt 0 ] && [ -z "$NVCC" ]; then CAN_BUILD=0; hint "A CUDA build needs the CUDA toolkit (nvcc), which is missing (see above)."; fi
  DO_BUILD=0
  if [ "$CAN_BUILD" -eq 0 ]; then warn "llama.cpp cannot be built until the tools above are installed."
  elif [ "$BUILD_LLAMA" = yes ]; then DO_BUILD=1
  elif [ "$BUILD_LLAMA" = ask ] && ask "Build llama.cpp now?" n; then DO_BUILD=1; fi
  if [ "$DO_BUILD" -eq 1 ]; then
    if [ -d "$LLAMA_CPP_DIR/.git" ]; then say "  ${D}$LLAMA_CPP_DIR exists already; using it as it is (no clone, no checkout)${N}"
    else
      run "clone llama.cpp" git clone "$LLAMA_CPP_REPO" "$LLAMA_CPP_DIR" && run "check out $LLAMA_CPP_REF" git -C "$LLAMA_CPP_DIR" checkout "$LLAMA_CPP_REF"
    fi
    CUDA_FLAG=OFF; [ "$GPU_COUNT" -gt 0 ] && CUDA_FLAG=ON
    run "configure" cmake -S "$LLAMA_CPP_DIR" -B "$LLAMA_CPP_DIR/build" "-DGGML_CUDA=$CUDA_FLAG" -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF \
      && run "build llama-server (this is the long part)" cmake --build "$LLAMA_CPP_DIR/build" --config Release -j "$THREADS" --target llama-server \
      && { [ "$DRY_RUN" -eq 1 ] || ok "built $LLAMA_CPP_DIR/build/bin/llama-server"; }
  else
    todo "build llama.cpp (./install.sh --build-llama), or point the wizard at a llama-server you already have"
  fi
fi

# ---- build the workspace ------------------------------------------------------------------------------------------
head_ "Moon-Pie"
BUILT=0
if [ "$NODE_OK" -eq 1 ] && have npm; then
  cd "$REPO" || exit 1
  NEED_INSTALL=0
  [ -d node_modules/@clack/prompts ] && [ -d node_modules/fastify ] && [ -d node_modules/zod ] || NEED_INSTALL=1
  [ package-lock.json -nt node_modules/.package-lock.json ] 2>/dev/null && NEED_INSTALL=1
  # The server needs no Electron binary (the desktop packages are built by electron-builder, which fetches its own).
  # npm ci: exactly the versions and integrity hashes of package-lock.json, nothing newer.
  if [ "$NEED_INSTALL" -eq 1 ]; then run "install JavaScript packages" env ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund || true
  else ok "JavaScript packages are installed"; fi
  # Build what is missing or older than its sources. The desktop app is not built here (see docs/DESKTOP.md).
  stale() { # stale <dist marker> <source dir>
    [ ! -e "$1" ] && return 0
    [ -n "$(find "$2" -type f -newer "$1" \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.html' -o -name '*.json' \) -not -path '*/node_modules/*' -not -path '*/dist/*' -print -quit 2>/dev/null)" ]
  }
  build_one() { # build_one <workspace> <dist marker> <source dir>
    if stale "$2" "$3"; then run "build $1" npm run build -w "$1" || return 1
    else ok "$1 is built and up to date"; fi
  }
  build_one @moonpie/shared packages/shared/dist/index.js packages/shared/src \
    && build_one @moonpie/harness packages/harness/dist/index.js packages/harness/src \
    && build_one @moonpie/server apps/server/dist/index.js apps/server/src \
    && build_one @moonpie/web apps/web/dist/index.html apps/web/src \
    && build_one @moonpie/installer installer/dist/cli.js installer/src \
    && BUILT=1
  if [ "$DRY_RUN" -eq 1 ]; then BUILT=0; [ -e installer/dist/cli.js ] && [ -e apps/server/dist/index.js ] && BUILT=1; fi
else
  warn "skipped: Node.js is not ready."
fi

# ---- summary ------------------------------------------------------------------------------------------------------
head_ "Summary"
if [ "$PROBLEMS" -gt 0 ]; then say "  ${R}$PROBLEMS problem(s)${N} must be fixed first, $WARNINGS warning(s)."
else say "  ${G}No blocking problem.${N} $WARNINGS warning(s)."; fi
if [ ${#TODO[@]} -gt 0 ]; then
  say "  Left to do:"
  for item in "${TODO[@]}"; do say "    - $item"; done
fi

if [ "$PROBLEMS" -gt 0 ] || [ "$BUILT" -ne 1 ]; then
  if [ "$DRY_RUN" -eq 1 ] && [ "$PROBLEMS" -eq 0 ]; then say "  Dry run: a real run builds the steps above, then starts the wizard."; exit 0; fi
  [ "$BUILT" -ne 1 ] && [ "$PROBLEMS" -eq 0 ] && say "  The build did not finish; see the log."
  exit 1
fi
if [ "$RUN_WIZARD" -eq 0 ]; then
  say "  Built. Start the wizard when you are ready:  $REPO/installer/bin/moonpie-setup"
  exit 0
fi
if [ "$DRY_RUN" -eq 1 ]; then
  say "  Next, the wizard would start in dry-run mode:  $REPO/installer/bin/moonpie-setup --dry-run ${WIZARD_ARGS[*]:-}"
  if [ ${#WIZARD_ARGS[@]} -gt 0 ]; then exec "$REPO/installer/bin/moonpie-setup" --dry-run "${WIZARD_ARGS[@]}"; fi
  exit 0
fi
if [ ${#WIZARD_ARGS[@]} -eq 0 ] && { [ ! -t 0 ] || [ ! -t 1 ] || [ "$ASSUME_YES" -eq 1 ]; }; then
  say "  Built. The wizard needs a terminal. Run:  $REPO/installer/bin/moonpie-setup"
  say "  Or unattended:  $REPO/installer/bin/moonpie-setup --config answers.json --yes   (docs/INSTALL.md)"
  exit 0
fi
say ""
exec "$REPO/installer/bin/moonpie-setup" "${WIZARD_ARGS[@]}"
