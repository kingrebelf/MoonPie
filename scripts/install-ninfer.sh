#!/usr/bin/env bash
# Build ninfer-serve (the NInfer engine, docs/NINFER.md) for Tesla V100 (sm_70) from a pinned commit of ninfer-volta.
#
#   scripts/install-ninfer.sh [--dest DIR] [--cuda DIR] [--commit SHA] [--jobs N]
#
# It never uses sudo: missing system packages are listed with the command to install them. The binary ends up in
# DIR/build/v100-release/apps/ninfer-serve; put that path in settings.llm.ninfer_binary.
set -euo pipefail

REPO_URL="https://github.com/drcain1/ninfer-volta.git"
# Tested with Moon-Pie's NInfer engine (9 Dec 2026). Change it only together with docs/NINFER.md.
COMMIT="ccad49ba1236aeff0fc82e5d806bde1aa9250775"
DEST="${HOME}/ninfer-volta"
CUDA_DIR=""
JOBS=2

while [ $# -gt 0 ]; do
  case "$1" in
    --dest) DEST="$2"; shift 2 ;;
    --cuda) CUDA_DIR="$2"; shift 2 ;;
    --commit) COMMIT="$2"; shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
fail() { printf 'install-ninfer: %s\n' "$*" >&2; exit 1; }

# CUDA 12.8 or 12.9: CUDA 13 dropped sm_70.
if [ -z "$CUDA_DIR" ]; then
  for candidate in /usr/local/cuda-12.9 /usr/local/cuda-12.8 "$HOME/cuda-12.9" "$HOME/cuda-12.8"; do
    if [ -x "$candidate/bin/nvcc" ]; then CUDA_DIR="$candidate"; break; fi
  done
fi
[ -n "$CUDA_DIR" ] && [ -x "$CUDA_DIR/bin/nvcc" ] || fail "no CUDA 12.8 or 12.9 found (CUDA 13 cannot build for V100). Install the CUDA 12.8 toolkit side by side (runfile with --toolkit --silent --toolkitpath=\$HOME/cuda-12.8 needs no sudo) and pass --cuda DIR."
NVCC_VERSION="$("$CUDA_DIR/bin/nvcc" --version | sed -n 's/.*release \([0-9]*\.[0-9]*\).*/\1/p')"
case "$NVCC_VERSION" in
  12.8|12.9) ;;
  *) fail "$CUDA_DIR has CUDA $NVCC_VERSION; NInfer for V100 needs 12.8 or 12.9" ;;
esac
say "CUDA $NVCC_VERSION at $CUDA_DIR"

missing=()
for tool in git cmake ninja pkg-config g++; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
if command -v cmake >/dev/null 2>&1; then
  cmake_version="$(cmake --version | sed -n '1s/[^0-9]*\([0-9]*\.[0-9]*\).*/\1/p')"
  if [ "$(printf '%s\n3.28\n' "$cmake_version" | sort -V | head -1)" != "3.28" ]; then missing+=("cmake>=3.28 (have $cmake_version; pip install --user cmake works without sudo)"); fi
fi
if command -v pkg-config >/dev/null 2>&1; then
  for lib in libcurl liburing hwloc libjpeg libavformat libavcodec libswscale libavutil; do
    pkg-config --exists "$lib" || missing+=("$lib")
  done
fi
if [ ${#missing[@]} -gt 0 ]; then
  printf 'install-ninfer: missing: %s\n' "${missing[*]}" >&2
  echo 'On Ubuntu: sudo apt install git cmake ninja-build pkg-config g++-13 libcurl4-openssl-dev liburing-dev libhwloc-dev libjpeg-dev libavformat-dev libavcodec-dev libswscale-dev libavutil-dev' >&2
  exit 1
fi

if [ ! -d "$DEST/.git" ]; then
  say "cloning $REPO_URL into $DEST"
  git clone --filter=blob:none "$REPO_URL" "$DEST"
fi
cd "$DEST"
git fetch --quiet origin "$COMMIT" 2>/dev/null || git fetch --quiet origin
git checkout --quiet --detach "$COMMIT"
say "ninfer-volta at $(git rev-parse --short HEAD)"

say "configuring (v100-release)"
cmake --preset v100-release -DCMAKE_CUDA_COMPILER="$CUDA_DIR/bin/nvcc" -DNINFER_ENABLE_DISTRIBUTED=OFF
say "building with $JOBS jobs (CUDA templates are large: about 2 jobs per 32 GiB of RAM)"
cmake --build --preset v100-release --parallel "$JOBS" --target ninfer-serve

BIN="$DEST/build/v100-release/apps/ninfer-serve"
[ -x "$BIN" ] || fail "the build finished without $BIN"
"$BIN" --help >/dev/null || fail "$BIN does not start (missing shared libraries? try: ldd $BIN)"
say "built $BIN"
echo
echo "Next: set settings.llm.ninfer_binary to $BIN, and add a model with engine \"ninfer\" (docs/NINFER.md)."
echo "io_uring must be allowed (sysctl kernel.io_uring_disabled=0) for the disk n-gram table."
