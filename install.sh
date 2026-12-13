#!/usr/bin/env bash
# Moon-Pie bootstrap.
#
# Checks this machine, installs what Moon-Pie needs, builds the workspace, then starts the guided wizard
# (moonpie-setup). It is safe to run again: every step looks first and only does what is left.
#
#   ./install.sh                  look, install what is missing (asking first), build, start the wizard
#   ./install.sh --dry-run        look and report what it would install; change nothing
#   ./install.sh --yes            do not ask: installs Node.js and llama.cpp for this user; runs sudo only with --sudo
#   ./install.sh --sudo           with --yes: also install missing system packages with sudo apt-get
#   ./install.sh --no-wizard      stop after the build
#   ./install.sh --llama=MODE     auto (default), build (from source; CUDA when there is an NVIDIA GPU),
#                                 download (an official prebuilt binary) or skip
#   ./install.sh --build-llama    the same as --llama=build
#   ./install.sh --no-node        do not install Node.js (stop if it is missing)
#   ./install.sh --log FILE       where the log goes (default: ./install.log)
#   ./install.sh -- <args>        pass the rest to moonpie-setup (for example: -- --config answers.json --yes)
#
# What it installs, for this user and without root: Node.js (the official build from nodejs.org) into
# ~/.local/share/moonpie, linked from ~/.local/bin; llama-server, built from source (CUDA when the GPU and the CUDA
# toolkit are there) or the official prebuilt binary of the same release. Every download is pinned to a version and
# checked against its sha256 before it is unpacked.
# With your yes (or --sudo), on Ubuntu and Debian: the missing system packages through sudo apt-get.
# What it never does: pipe a download into a shell, touch systemd, the firewall or SSH, or delete anything of yours.

set -u
set -o pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="$REPO/install.log"
DRY_RUN=0
ASSUME_YES=0
ALLOW_SUDO=0
RUN_WIZARD=1
LLAMA_MODE=auto
INSTALL_NODE=1
WIZARD_ARGS=()
ORIGINAL_PATH="$PATH"

# Where the tools this script installs go (per user, no root).
TOOLS_DIR="${MOONPIE_TOOLS_DIR:-$HOME/.local/share/moonpie}"
USER_BIN="$HOME/.local/bin"

# Node.js: the official Linux build from nodejs.org, pinned by version and by the sha256 of its SHASUMS256.txt.
NODE_VERSION=22.23.5
NODE_SHA256_x64=c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1
NODE_SHA256_arm64=8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3

# llama.cpp prebuilt binaries: the official release assets of the same tag as LLAMA_CPP_REF below. Upstream
# publishes no Linux CUDA build: with an NVIDIA GPU the script builds from source, and downloads the Vulkan build
# (which also runs on NVIDIA cards, a little slower) only when it cannot.
LLAMA_BIN_TAG=b10488
LLAMA_BIN_SHA256_ubuntu_x64=5a7073371d5a9b8e39978b35f49b2ff244f7a064edb92f0326d94e12b52261dd
LLAMA_BIN_SHA256_ubuntu_vulkan_x64=f180b1e34714a978b57af5ba0badffaec442a187bf9ebf224045e3df24aa0684
LLAMA_BIN_SHA256_ubuntu_arm64=e977e13e9d72b8ee0068336bb9196f4f8158e8b53b8d502dc8bdb55eaea1222f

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
    --sudo) ALLOW_SUDO=1 ;;
    --no-wizard) RUN_WIZARD=0 ;;
    --build-llama) LLAMA_MODE=build ;;
    --no-build-llama) LLAMA_MODE=skip ;;
    --llama=*) LLAMA_MODE="${1#--llama=}" ;;
    --llama) shift; LLAMA_MODE="${1:?--llama needs auto, build, download or skip}" ;;
    --no-node) INSTALL_NODE=0 ;;
    --log) shift; LOG="${1:?--log needs a file}" ;;
    --help|-h) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --) shift; WIZARD_ARGS=("$@"); break ;;
    *) echo "install.sh: unknown option $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done
case "$LLAMA_MODE" in auto|build|download|skip) ;; *) echo "install.sh: --llama must be auto, build, download or skip" >&2; exit 2 ;; esac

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

# fetch <url> <file>: HTTPS only, follows redirects, retries.
fetch() {
  if have curl; then curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$2" "$1"
  elif have wget; then wget -q --https-only -t 3 -O "$2" "$1"
  else echo "neither curl nor wget is installed" >&2; return 127; fi
}

# install_tarball <what> <url> <sha256> <dest dir>: download into a temporary directory, check the sha256, unpack
# (the archive must hold one top directory) and move that directory to <dest dir>. Nothing is unpacked or moved
# when the sum does not match. <dest dir> is named after the version, so one that exists is already installed.
install_tarball() {
  local what="$1" url="$2" sum="$3" dest="$4" tmp top got
  if [ -d "$dest" ]; then ok "$what is already unpacked in $dest"; return 0; fi
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '  %swould download%s  %s\n' "$D" "$N" "$url"
    printf '  %swould check%s     sha256 %s, then unpack into %s\n' "$D" "$N" "$sum" "$dest"
    return 0
  fi
  have tar || { bad "tar is missing: cannot unpack $what."; return 1; }
  have sha256sum || { bad "sha256sum is missing: cannot check $what."; return 1; }
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/moonpie-download.XXXXXX")" || { bad "cannot make a temporary directory"; return 1; }
  if ! run "download $what" fetch "$url" "$tmp/archive.tar.gz"; then rm -rf "$tmp"; return 1; fi
  got="$(sha256sum "$tmp/archive.tar.gz" | awk '{print $1}')"
  if [ "$got" != "$sum" ]; then
    bad "$what: the download's sha256 is $got, not the pinned $sum. Nothing was installed."
    hint "A proxy or a damaged download can cause this; run again. If it persists, report it."
    rm -rf "$tmp"; return 1
  fi
  ok "$what: sha256 matches"
  mkdir -p "$tmp/unpacked"
  if ! run "unpack $what" tar -xzf "$tmp/archive.tar.gz" -C "$tmp/unpacked"; then rm -rf "$tmp"; return 1; fi
  if [ "$(find "$tmp/unpacked" -mindepth 1 -maxdepth 1 | wc -l)" -ne 1 ]; then bad "$what: the archive does not hold one top directory"; rm -rf "$tmp"; return 1; fi
  top="$(find "$tmp/unpacked" -mindepth 1 -maxdepth 1)"
  mkdir -p "$(dirname "$dest")" && mv "$top" "$dest" || { bad "cannot move $what to $dest"; rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  ok "installed $what in $dest"
}

# link_into <target> <link>: a symlink, but never over a real file (only over a symlink this script could have made).
link_into() {
  [ "$DRY_RUN" -eq 1 ] && return 0
  if [ -e "$2" ] && [ ! -L "$2" ]; then warn "$2 exists and is not a link; left as it is."; return 1; fi
  mkdir -p "$(dirname "$2")" && ln -sfn "$1" "$2"
}

# sudo_ready: 0 when package installs can run (as root, or sudo works; it asks for the password here).
sudo_ready() {
  if [ "$(id -u)" -eq 0 ]; then return 0; fi
  have sudo || { hint "sudo is not installed: run the command above as root."; return 1; }
  [ "$DRY_RUN" -eq 1 ] && return 0
  # Ask for the password here, on the terminal: the install itself writes to the log, where a prompt would be hidden.
  if [ -t 0 ]; then sudo -v || return 1; else sudo -n true 2>/dev/null || { hint "sudo needs a password and there is no terminal to ask in."; return 1; }; fi
}

# ask_install "question": interactive runs ask (default yes); --yes says yes only for what needs no root.
ask_install() { # ask_install "question" needs_root(0|1)
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  if [ "$ASSUME_YES" -eq 1 ] || [ ! -t 0 ]; then
    if [ "${2:-0}" -eq 1 ] && [ "$ALLOW_SUDO" -eq 0 ]; then log "not asked (needs root, no --sudo): $1"; return 1; fi
    log "not asked (yes): $1"; return 0
  fi
  ask "$1" y
}

say "${B}Moon-Pie bootstrap${N}  (repository: $REPO)"
[ "$DRY_RUN" -eq 1 ] && say "${Y}Dry run: nothing will be changed.${N}"
[ "$LOG" != /dev/null ] && say "${D}Log: $LOG${N}"

if [ "$(id -u)" -eq 0 ]; then
  warn "running as root. Moon-Pie should run as an ordinary user; the wizard can set up a dedicated one."
fi

# ---- operating system ---------------------------------------------------------------------------------------------
head_ "Operating system"
OS_ID=unknown; OS_LIKE=; OS_NAME=unknown; OS_VERSION=
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  OS_ID="$(. /etc/os-release; printf '%s' "${ID:-unknown}")"
  OS_LIKE="$(. /etc/os-release; printf '%s' "${ID_LIKE:-}")"
  OS_NAME="$(. /etc/os-release; printf '%s' "${PRETTY_NAME:-$OS_ID}")"
  OS_VERSION="$(. /etc/os-release; printf '%s' "${VERSION_ID:-}")"
fi
APT=0
case " $OS_ID $OS_LIKE " in *" ubuntu "*|*" debian "*) APT=1 ;; esac
if [ "$(uname -s)" != Linux ]; then
  bad "this is $(uname -s). The Moon-Pie server needs Linux (the desktop app runs on Windows, macOS and Linux: get it from your server's /downloads page)."
  case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) hint "On Windows, run the server in WSL 2: 'wsl --install -d Ubuntu-24.04', then clone and run ./install.sh inside Ubuntu (not tested yet).";; esac
  exit 1
elif [ "$APT" -eq 1 ]; then
  ok "$OS_NAME ($(uname -m), kernel $(uname -r))"
else
  warn "$OS_NAME is not Ubuntu or Debian. Moon-Pie has only been run on Ubuntu."
  hint "It should work on any recent Linux with systemd. Package names below are for apt:"
  hint "use your distribution's names (dnf, pacman, zypper) for git, gcc, cmake, python3 and bubblewrap."
fi
[ "$(uname -m)" = x86_64 ] || warn "architecture $(uname -m): only x86_64 has been tested (CUDA wheels of the workers are x86_64)."
case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) ARCH=other ;; esac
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
# Other drives: the wizard can put the model files on one of them (step 1), so say which have room.
if have df; then
  OTHER_DRIVES="$(df -P -k -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs -x vfat 2>/dev/null \
    | awk -v here="$(df -P -k "$DATA_PARENT" | awk 'NR==2 {print $6}')" 'NR>1 && $6 != here && $6 !~ /^\/(boot|snap|var\/lib\/docker)/ && $4 > 31457280 {printf "%s (%d GB free)  ", $6, $4/1048576}')"
  if [ -n "$OTHER_DRIVES" ]; then
    hint "Other drives with room: ${OTHER_DRIVES%  }"
    hint "The wizard asks where model files go (step 1), lists the drives, and tests the read speed of the one you pick."
  fi
fi

# ---- GPUs: NVIDIA (CUDA), AMD (ROCm or Vulkan), Intel Arc (Vulkan) -------------------------------------------------
head_ "GPU"
GPU_COUNT=0   # NVIDIA cards: CUDA
AMD_COUNT=0; INTEL_COUNT=0; AMD_SLOTS=" "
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
fi
# AMD and Intel cards, from sysfs (docs/GPU-SUPPORT.md). APUs (under 2 GB of their own VRAM) and Intel's built-in
# graphics are left out: they share system RAM and would only slow the models down.
for card in "${MOONPIE_DRM_DIR:-/sys/class/drm}"/card*; do   # MOONPIE_DRM_DIR: a made-up tree, for tests
  case "${card##*/}" in card[0-9]|card[0-9][0-9]) ;; *) continue ;; esac
  dev="$card/device"; [ -r "$dev/vendor" ] || continue
  slot="$(basename "$(readlink -f "$dev")")"
  label="$(have lspci && lspci -s "$slot" 2>/dev/null | sed 's/^[^:]*:[^:]*: //' | head -n1)"
  case "$(cat "$dev/vendor" 2>/dev/null)" in
    0x1002)
      vram="$(cat "$dev/mem_info_vram_total" 2>/dev/null || echo 0)"
      if [ "$vram" -gt 0 ] && [ "$vram" -lt 2147483648 ]; then say "  ${D}skip${N}  $label (built into the CPU)"; continue; fi
      case "$AMD_SLOTS" in *" $slot "*) continue ;; esac
      AMD_SLOTS="$AMD_SLOTS$slot "; AMD_COUNT=$((AMD_COUNT + 1))
      ok "AMD GPU ${label:-$slot}$([ "$vram" -gt 0 ] && printf ', %s MiB' "$((vram / 1048576))")" ;;
    0x8086)
      if printf '%s' "$label" | grep -qiE 'arc|dg2|battlemage|alchemist'; then INTEL_COUNT=$((INTEL_COUNT + 1)); ok "Intel GPU $label"; fi ;;
  esac
done
ANY_GPU=$((GPU_COUNT + AMD_COUNT + INTEL_COUNT))
if [ "$ANY_GPU" -eq 0 ]; then
  warn "no GPU found. Without one only a slow CPU-bound LLM, or external model servers, can be used."
  [ "$APT" -eq 1 ] && hint "NVIDIA on Ubuntu: sudo ubuntu-drivers install   (then reboot). AMD and Intel cards need no extra driver on a recent kernel."
fi
# ROCm, for a faster llama.cpp on AMD cards it still supports (RX 6000 / 7000 / 9000, Instinct). Older cards such as
# the RX 400 / 500 series (gfx803) and Vega run through Vulkan instead.
ROCM_TARGETS=""; HSA_OVERRIDE=""; ROCM_WHY=""
HIPCC="$(command -v hipcc 2>/dev/null || { [ -x /opt/rocm/bin/hipcc ] && echo /opt/rocm/bin/hipcc; } || true)"
ROCMINFO="$(command -v rocminfo 2>/dev/null || { [ -x /opt/rocm/bin/rocminfo ] && echo /opt/rocm/bin/rocminfo; } || true)"
if [ "$AMD_COUNT" -gt 0 ]; then
  if [ -n "$HIPCC" ] && [ -n "$ROCMINFO" ]; then
    for gfx in $("$ROCMINFO" 2>/dev/null | grep -o 'gfx[0-9a-f]\{3,4\}' | sort -u); do
      case "$gfx" in
        gfx908|gfx90a|gfx942|gfx950|gfx1030|gfx1100|gfx1101|gfx1102|gfx1151|gfx1200|gfx1201) ROCM_TARGETS="$ROCM_TARGETS $gfx" ;;
        gfx1031|gfx1032|gfx1033|gfx1034|gfx1035|gfx1036) ROCM_TARGETS="$ROCM_TARGETS gfx1030"; HSA_OVERRIDE="${HSA_OVERRIDE:-10.3.0}" ;;
        gfx1103|gfx1150) ROCM_TARGETS="$ROCM_TARGETS gfx1100"; HSA_OVERRIDE="${HSA_OVERRIDE:-11.0.0}" ;;
        gfx000) ;;
        *) ROCM_WHY="$gfx is not supported by ROCm"; ROCM_TARGETS=""; break ;;
      esac
    done
    ROCM_TARGETS="$(printf '%s\n' $ROCM_TARGETS | sort -u | tr '\n' ';' | sed 's/;$//')"
    [ -z "$ROCM_TARGETS" ] && [ -z "$ROCM_WHY" ] && ROCM_WHY="rocminfo lists no card"
    if [ -n "$ROCM_TARGETS" ]; then ok "ROCm: $HIPCC, targets $ROCM_TARGETS${HSA_OVERRIDE:+ (HSA_OVERRIDE_GFX_VERSION=$HSA_OVERRIDE)}"
    else say "  ${D}note${N}  ROCm is installed but $ROCM_WHY: llama.cpp uses Vulkan on the AMD card(s)."; fi
  else say "  ${D}note${N}  ROCm is not installed: llama.cpp uses Vulkan on the AMD card(s), which works on every Radeon from the RX 400 series on."; fi
fi
# Which llama.cpp: CUDA for NVIDIA alone, ROCm for supported AMD cards alone, Vulkan for every other GPU and for a
# mix of makers, the CPU build without a GPU. The wizard reads the same choice from packages/shared/src/gpu-support.ts.
if [ "$ANY_GPU" -eq 0 ]; then LLAMA_BACKEND=cpu
elif [ "$GPU_COUNT" -eq "$ANY_GPU" ]; then LLAMA_BACKEND=cuda
elif [ "$AMD_COUNT" -eq "$ANY_GPU" ] && [ -n "$ROCM_TARGETS" ]; then LLAMA_BACKEND=rocm
else LLAMA_BACKEND=vulkan; fi
[ "$ANY_GPU" -gt 0 ] && ok "llama.cpp for these cards: $LLAMA_BACKEND"
find_nvcc() {
  NVCC="$(command -v nvcc 2>/dev/null || true)"
  if [ -z "$NVCC" ] && [ -x /usr/local/cuda/bin/nvcc ]; then NVCC=/usr/local/cuda/bin/nvcc; fi
  return 0
}
find_nvcc
if [ -n "$NVCC" ]; then ok "CUDA toolkit: $("$NVCC" --version 2>/dev/null | sed -n 's/.*release \([0-9.]*\).*/\1/p' | head -n1) ($NVCC)"
elif [ "$LLAMA_BACKEND" = cuda ]; then
  warn "the CUDA toolkit (nvcc) was not found. It is only needed to BUILD things: llama.cpp with CUDA, and the 3D worker's extensions."
fi
have_vulkan() { { ldconfig -p 2>/dev/null || /sbin/ldconfig -p 2>/dev/null; } | grep -q 'libvulkan\.so\.1'; }

# Where a llama-server may already be: PATH, a source build, the prebuilt this script installs, the usual places.
find_llama() {
  LLAMA=""
  local candidate
  for candidate in "$(command -v llama-server 2>/dev/null || true)" "$LLAMA_CPP_DIR/build/bin/llama-server" "$TOOLS_DIR/llama.cpp/llama-server" "$HOME/llama.cpp-qwen38/build/bin/llama-server" /opt/llama.cpp/build/bin/llama-server /usr/local/bin/llama-server; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then LLAMA="$candidate"; return 0; fi
  done
  return 1
}
find_llama

# ---- system packages ----------------------------------------------------------------------------------------------
head_ "System packages"
APT_WANT=()
have git || APT_WANT+=(git)
have curl || have wget || APT_WANT+=(curl)
have python3 || APT_WANT+=(python3)
{ have gcc && have g++ && have make; } || APT_WANT+=(build-essential)
have cmake || APT_WANT+=(cmake)
have bwrap || APT_WANT+=(bubblewrap)
have ffmpeg || APT_WANT+=(ffmpeg)
# The Vulkan loader lets the prebuilt llama.cpp use an NVIDIA GPU when no CUDA build can be made.
if [ -z "$LLAMA" ] && [ "$ANY_GPU" -gt 0 ] && ! have_vulkan; then APT_WANT+=(libvulkan1); fi
# AMD and Intel cards need Mesa's Vulkan drivers (RADV, ANV) for that build.
if [ "$LLAMA_BACKEND" = vulkan ] && [ $((AMD_COUNT + INTEL_COUNT)) -gt 0 ] && ! ls /usr/share/vulkan/icd.d/radeon_icd*.json /usr/share/vulkan/icd.d/intel_icd*.json >/dev/null 2>&1; then APT_WANT+=(mesa-vulkan-drivers); fi
# The CUDA toolkit, to build llama.cpp for the GPU. Ubuntu 24.04's package (CUDA 12.0) builds it; 22.04's (CUDA 11.5)
# fails with its own gcc 11, and Debian's needs the non-free section: there NVIDIA's repository is the way.
WANT_CUDA=0
if [ -z "$LLAMA" ] && [ "$LLAMA_BACKEND" = cuda ] && [ -z "$NVCC" ] && { [ "$LLAMA_MODE" = auto ] || [ "$LLAMA_MODE" = build ]; }; then
  if [ "$OS_ID" = ubuntu ] && [ "${OS_VERSION%%.*}" -ge 24 ] 2>/dev/null; then WANT_CUDA=1
  else
    say "  ${D}note${N}  the CUDA toolkit is missing; this system's own package is too old or not enabled for a llama.cpp build."
    hint "For a CUDA build, install it from NVIDIA (https://developer.nvidia.com/cuda-downloads) and run ./install.sh again."
    hint "Until then llama.cpp is downloaded as the official Vulkan build, which also runs on the GPU."
  fi
fi
SUDO=""
APT_UPDATED=0
# apt or dpkg may be busy (an unattended upgrade, a package manager window). Wait for the lock instead of
# failing the whole install; the default of 180s is plenty for those to finish.
APT_LOCK_TIMEOUT="${APT_LOCK_TIMEOUT:-180}"
PLANNED=" "   # dry run: what a real run would install here, so the llama.cpp plan below matches a real run
apt_install() { # apt_install <package>...
  local failed=0
  if [ "$APT_UPDATED" -eq 0 ]; then
    run "update the package lists" $SUDO apt-get -o DPkg::Lock::Timeout="$APT_LOCK_TIMEOUT" update || failed=1
    APT_UPDATED=1
  fi
  [ "$failed" -eq 0 ] || return 1
  run "install $*" $SUDO env DEBIAN_FRONTEND=noninteractive \
    apt-get -o DPkg::Lock::Timeout="$APT_LOCK_TIMEOUT" install -y --no-install-recommends "$@" || failed=1
  if [ "$failed" -eq 1 ]; then
    hint "if another package manager (unattended-upgrades, a GUI update window) holds the apt lock, wait for it to finish and run ./install.sh again."
  fi
  return "$failed"
}
if [ ${#APT_WANT[@]} -eq 0 ] && [ "$WANT_CUDA" -eq 0 ]; then ok "the system packages Moon-Pie uses are installed"
elif [ "$APT" -eq 1 ]; then
  SUDO_OK=0
  if [ "$(id -u)" -ne 0 ]; then SUDO=sudo; fi
  if [ ${#APT_WANT[@]} -gt 0 ]; then
    say "  ${Y}missing${N}  ${APT_WANT[*]}"
    if ask_install "Install them now with sudo apt-get install?" 1 && sudo_ready; then
      SUDO_OK=1
      apt_install "${APT_WANT[@]}" || true
      [ "$DRY_RUN" -eq 1 ] && PLANNED="$PLANNED${APT_WANT[*]} "
    else
      hint "Not installed. To install them yourself: sudo apt-get install ${APT_WANT[*]}"
      [ "$ASSUME_YES" -eq 1 ] && hint "(--yes runs sudo only with --sudo)"
    fi
  fi
  if [ "$WANT_CUDA" -eq 1 ]; then
    say "  ${Y}missing${N}  the CUDA toolkit (nvidia-cuda-toolkit, about 3 GB), to build llama.cpp for your NVIDIA GPU."
    hint "Without it, llama.cpp is downloaded as the official Vulkan build: it also runs on the GPU, a little slower."
    if ask_install "Install the CUDA toolkit with sudo apt-get?" 1 && { [ "$SUDO_OK" -eq 1 ] || sudo_ready; }; then
      apt_install nvidia-cuda-toolkit && find_nvcc
      [ "$DRY_RUN" -eq 1 ] && PLANNED="${PLANNED}nvidia-cuda-toolkit "
      [ -n "$NVCC" ] && ok "CUDA toolkit: $NVCC"
    else hint "To install it yourself: sudo apt-get install nvidia-cuda-toolkit"; fi
  fi
else
  warn "missing: ${APT_WANT[*]}${APT_WANT[*]:+ }(apt's names: install your distribution's equivalents and run ./install.sh again)."
fi
hash -r

# ---- Node.js ------------------------------------------------------------------------------------------------------
head_ "Node.js"
NODE_DIR="$TOOLS_DIR/node-v$NODE_VERSION-linux-$ARCH"
# A Node.js this script installed before comes first, for this run and the wizard it starts.
if [ -x "$NODE_DIR/bin/node" ]; then PATH="$NODE_DIR/bin:$PATH"; export PATH; fi
node_ok() {
  have node || { NODE_V=""; return 1; }
  NODE_V="$(node -v 2>/dev/null | sed 's/^v//')"
  local major="${NODE_V%%.*}" rest="${NODE_V#*.}" minor
  minor="${rest%%.*}"
  case "$major$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt "$NODE_MIN_MAJOR" ] || { [ "$major" -eq "$NODE_MIN_MAJOR" ] && [ "$minor" -ge "$NODE_MIN_MINOR" ]; }
}
NODE_OK=0
if node_ok; then ok "node $NODE_V ($(command -v node)), npm $(npm -v 2>/dev/null || echo '?')"; NODE_OK=1
else
  if [ -n "$NODE_V" ]; then NODE_WHY="node $NODE_V is too old"; else NODE_WHY="Node.js is not installed"; fi
  NODE_SUM=""
  case "$ARCH" in x64) NODE_SUM="$NODE_SHA256_x64" ;; arm64) NODE_SUM="$NODE_SHA256_arm64" ;; esac
  NODE_INSTALLED=0
  if [ "$INSTALL_NODE" -eq 1 ] && [ -n "$NODE_SUM" ]; then
    say "  ${Y}missing${N}  $NODE_WHY: Moon-Pie needs $NODE_MIN_MAJOR.$NODE_MIN_MINOR or newer (it uses the built-in SQLite)."
    hint "It can be installed now, for this user and without root: the official Node.js $NODE_VERSION from nodejs.org"
    hint "(about 30 MB, checked against its pinned sha256) into $NODE_DIR, with node, npm and npx linked from $USER_BIN."
    if ask_install "Install Node.js $NODE_VERSION now?" 0; then
      if install_tarball "Node.js $NODE_VERSION" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.gz" "$NODE_SUM" "$NODE_DIR"; then
        NODE_INSTALLED=1
        if [ "$DRY_RUN" -eq 1 ]; then printf '  %swould link%s     node, npm, npx into %s\n' "$D" "$N" "$USER_BIN"
        else
          for bin in node npm npx; do link_into "$NODE_DIR/bin/$bin" "$USER_BIN/$bin"; done
          PATH="$NODE_DIR/bin:$PATH"; export PATH; hash -r
          if node_ok; then ok "node $NODE_V ($(command -v node)), npm $(npm -v 2>/dev/null || echo '?')"; NODE_OK=1
          else bad "the Node.js just installed in $NODE_DIR does not run."; fi
          case ":$ORIGINAL_PATH:" in
            *":$USER_BIN:"*) ;;
            *) hint "$USER_BIN is not on your PATH yet. It is from your next login on Ubuntu; or add to ~/.bashrc:"
               hint "  export PATH=\"$USER_BIN:\$PATH\"" ;;
          esac
        fi
      fi
    fi
  fi
  if [ "$NODE_INSTALLED" -eq 0 ]; then
    bad "$NODE_WHY. Moon-Pie needs $NODE_MIN_MAJOR.$NODE_MIN_MINOR or newer."
    if [ "$INSTALL_NODE" -eq 1 ] && [ -n "$NODE_SUM" ]; then hint "Run ./install.sh again and answer yes, or install it yourself:"
    else hint "Install it yourself:"; fi
    hint "  nvm (per user, no root):   https://github.com/nvm-sh/nvm#installing-and-updating, then: nvm install 22"
    hint "  NodeSource (system wide):  https://github.com/nodesource/distributions#installation-instructions"
    todo "install Node.js $NODE_MIN_MAJOR.$NODE_MIN_MINOR or newer, then run ./install.sh again"
  fi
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
find_llama
if [ -n "$LLAMA" ]; then
  ok "found $LLAMA ($("$LLAMA" --version 2>&1 | sed -n 's/^version: *//p' | head -n1))"
  if [ "$ANY_GPU" -gt 0 ] && ! ls "$(dirname "$(readlink -f "$LLAMA")")"/libggml-cuda* "$(dirname "$(readlink -f "$LLAMA")")"/libggml-vulkan* "$(dirname "$(readlink -f "$LLAMA")")"/libggml-hip* >/dev/null 2>&1 \
    && ! { have ldd && ldd "$LLAMA" 2>/dev/null | grep -qi 'cuda\|cublas\|vulkan\|hip'; }; then
    warn "this llama-server does not look like a CUDA, ROCm or Vulkan build: the LLM would run on the CPU."
  fi
elif [ "$LLAMA_MODE" = skip ]; then
  say "  ${Y}none${N}  no llama-server was found, and --llama=skip leaves it so."
  todo "install llama.cpp (./install.sh --llama=auto), or point the wizard at a llama-server you already have"
else
  say "  ${Y}none${N}  no llama-server was found (PATH, $LLAMA_CPP_DIR, $TOOLS_DIR/llama.cpp, /opt/llama.cpp, /usr/local/bin)."
  # Can it be built here? A CUDA build when there is an NVIDIA GPU, so the toolkit is needed then.
  CAN_BUILD=1; WHY_NO_BUILD=""
  planned() { case "$PLANNED" in *" $1 "*) return 0 ;; esac; return 1; }
  for tool in git gcc g++ make cmake; do
    package=$tool; case "$tool" in gcc|g++|make) package=build-essential ;; esac
    have "$tool" || planned "$package" || { CAN_BUILD=0; WHY_NO_BUILD="$WHY_NO_BUILD $tool"; }
  done
  if [ "$LLAMA_BACKEND" = cuda ] && [ -z "$NVCC" ] && ! planned nvidia-cuda-toolkit; then CAN_BUILD=0; WHY_NO_BUILD="$WHY_NO_BUILD nvcc(CUDA toolkit)"; fi
  CUDA_FLAG=OFF; [ "$LLAMA_BACKEND" = cuda ] && CUDA_FLAG=ON
  HIP_FLAG=OFF; [ "$LLAMA_BACKEND" = rocm ] && HIP_FLAG=ON
  # Which official prebuilt fits: Vulkan with an NVIDIA GPU (when the Vulkan loader is there), else the CPU build.
  VARIANT=""
  case "$ARCH" in
    x64) if [ "$ANY_GPU" -gt 0 ] && { have_vulkan || [ "$DRY_RUN" -eq 1 ]; }; then VARIANT=ubuntu-vulkan-x64; else VARIANT=ubuntu-x64; fi ;;
    arm64) VARIANT=ubuntu-arm64 ;;
  esac
  case "$LLAMA_MODE" in
    build) PLAN=build ;;
    download) PLAN=download ;;
    *) if { [ "$LLAMA_BACKEND" = cuda ] || [ "$LLAMA_BACKEND" = rocm ]; } && [ "$CAN_BUILD" -eq 1 ]; then PLAN=build
       elif [ -n "$VARIANT" ]; then PLAN=download
       else PLAN=build; fi ;;
  esac
  if [ "$PLAN" = build ] && [ "$CAN_BUILD" -eq 0 ]; then
    if [ "$LLAMA_MODE" = build ] || [ -z "$VARIANT" ]; then PLAN=none; bad "llama.cpp cannot be built here: missing$WHY_NO_BUILD (see above)."
    else PLAN=download; fi
  fi
  if [ "$PLAN" = download ] && [ -z "$VARIANT" ]; then PLAN=none; bad "there is no prebuilt llama.cpp for $(uname -m); it has to be built (./install.sh --llama=build)."; fi

  download_llama() {
    local sum dest="$TOOLS_DIR/llama.cpp-$LLAMA_BIN_TAG-$VARIANT"
    case "$VARIANT" in
      ubuntu-x64) sum="$LLAMA_BIN_SHA256_ubuntu_x64" ;;
      ubuntu-vulkan-x64) sum="$LLAMA_BIN_SHA256_ubuntu_vulkan_x64" ;;
      ubuntu-arm64) sum="$LLAMA_BIN_SHA256_ubuntu_arm64" ;;
    esac
    install_tarball "llama.cpp $LLAMA_BIN_TAG ($VARIANT)" "https://github.com/ggml-org/llama.cpp/releases/download/$LLAMA_BIN_TAG/llama-$LLAMA_BIN_TAG-bin-$VARIANT.tar.gz" "$sum" "$dest" || return 1
    if [ "$DRY_RUN" -eq 1 ]; then printf '  %swould link%s     %s -> %s\n' "$D" "$N" "$TOOLS_DIR/llama.cpp" "$dest"; return 0; fi
    link_into "$dest" "$TOOLS_DIR/llama.cpp" || return 1
    if "$TOOLS_DIR/llama.cpp/llama-server" --version >>"$LOG" 2>&1; then ok "llama-server is ready: $TOOLS_DIR/llama.cpp/llama-server"
    else bad "the downloaded llama-server does not run here (see $LOG)."; return 1; fi
  }
  build_llama() {
    if [ -d "$LLAMA_CPP_DIR/.git" ]; then say "  ${D}$LLAMA_CPP_DIR exists already; using it as it is (no clone, no checkout)${N}"
    else
      run "clone llama.cpp" git clone "$LLAMA_CPP_REPO" "$LLAMA_CPP_DIR" && run "check out $LLAMA_CPP_REF" git -C "$LLAMA_CPP_DIR" checkout "$LLAMA_CPP_REF" || return 1
    fi
    local cuda_args=()
    [ "$CUDA_FLAG" = ON ] && [ -n "$NVCC" ] && cuda_args=("-DCMAKE_CUDA_COMPILER=$NVCC")
    # nvcc refuses a host gcc newer than its CUDA version supports (CUDA 12.4: gcc 13). Ubuntu 26.04's
    # default gcc is 15, so prefer g++-13 when the toolkit brought it in.
    if [ "$CUDA_FLAG" = ON ] && [ -n "$NVCC" ] && have gcc && [ "$(gcc -dumpversion 2>/dev/null | cut -d. -f1)" -gt 13 ] 2>/dev/null && have g++-13; then
      cuda_args+=("-DCMAKE_CUDA_HOST_COMPILER=$(command -v g++-13)")
    fi
    # ROCm: hipcc's clang, for the targets rocminfo listed.
    [ "$HIP_FLAG" = ON ] && cuda_args=("-DGGML_HIP=ON" "-DAMDGPU_TARGETS=$ROCM_TARGETS" "-DCMAKE_HIP_COMPILER=$(dirname "$HIPCC")/../llvm/bin/clang")
    run "configure" cmake -S "$LLAMA_CPP_DIR" -B "$LLAMA_CPP_DIR/build" "-DGGML_CUDA=$CUDA_FLAG" ${cuda_args[@]+"${cuda_args[@]}"} -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF \
      && run "build llama-server (this is the long part)" cmake --build "$LLAMA_CPP_DIR/build" --config Release -j "$THREADS" --target llama-server \
      || return 1
    [ "$DRY_RUN" -eq 1 ] || ok "built $LLAMA_CPP_DIR/build/bin/llama-server"
  }

  case "$PLAN" in
    build)
      hint "It will be built from source ($LLAMA_CPP_REPO, pinned to $LLAMA_CPP_REF), $([ "$CUDA_FLAG" = ON ] && echo 'with CUDA for your GPU' || { [ "$HIP_FLAG" = ON ] && echo "with ROCm for your AMD GPU ($ROCM_TARGETS)"; } || echo 'for the CPU'):"
      hint "  git clone $LLAMA_CPP_REPO $LLAMA_CPP_DIR && git -C $LLAMA_CPP_DIR checkout $LLAMA_CPP_REF"
      hint "  cmake -S $LLAMA_CPP_DIR -B $LLAMA_CPP_DIR/build -DGGML_CUDA=$CUDA_FLAG$([ "$HIP_FLAG" = ON ] && printf ' -DGGML_HIP=ON -DAMDGPU_TARGETS=%s' "'$ROCM_TARGETS'") -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF"
      hint "  cmake --build $LLAMA_CPP_DIR/build --config Release -j $THREADS --target llama-server"
      hint "It takes 5 to 20 minutes and about 2 GB of disk. No root is needed."
      if [ "$LLAMA_MODE" = build ] || ask_install "Build llama.cpp now?" 0; then
        PROBLEMS_BEFORE=$PROBLEMS
        if ! build_llama; then
          if [ -n "$VARIANT" ] && [ "$LLAMA_MODE" = auto ]; then
            PROBLEMS=$PROBLEMS_BEFORE
            warn "the build failed (the log has why); downloading the official prebuilt instead."
            download_llama || true
          fi
        fi
      else todo "install llama.cpp (./install.sh --llama=build or --llama=download), or point the wizard at a llama-server you already have"; fi
      ;;
    download)
      hint "The official prebuilt llama.cpp $LLAMA_BIN_TAG ($VARIANT, the same release as the pinned source) will be downloaded"
      hint "from github.com/ggml-org/llama.cpp, checked against its pinned sha256, into $TOOLS_DIR. No root is needed."
      if [ "$LLAMA_BACKEND" = cuda ] && [ "$VARIANT" = ubuntu-vulkan-x64 ]; then
        hint "Upstream publishes no Linux CUDA build: the Vulkan build runs on the NVIDIA GPU, somewhat slower than CUDA."
        hint "For CUDA later: install the CUDA toolkit, then ./install.sh --llama=build (set llm.binary to the new one)."
      elif [ "$VARIANT" = ubuntu-vulkan-x64 ]; then
        hint "The Vulkan build runs on every card found here (AMD, Intel and NVIDIA alike)."
        [ -n "$HSA_OVERRIDE" ] && hint "(ROCm would also need HSA_OVERRIDE_GFX_VERSION=$HSA_OVERRIDE for these cards.)"
      elif [ "$ANY_GPU" -gt 0 ]; then
        warn "this is the CPU build (no Vulkan loader was found): the LLM would run on the CPU. Install libvulkan1, or the CUDA toolkit and use --llama=build."
      fi
      if [ "$LLAMA_MODE" = download ] || ask_install "Download llama.cpp now?" 0; then download_llama || true
      else todo "install llama.cpp (./install.sh --llama=download or --llama=build), or point the wizard at a llama-server you already have"; fi
      ;;
    *) todo "install llama.cpp, or point the wizard at a llama-server you already have" ;;
  esac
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
