#!/usr/bin/env bash
# Build ninfer-serve (the NInfer engine, docs/NINFER.md) for the cards one NInfer build has kernels for:
#
#   volta      Tesla V100 (sm_70)                 ninfer-volta, CUDA 12.8 or 12.9   (tested by Moon-Pie)
#   ampere     RTX 3090 / 3090 Ti / 4090 / A100   ninfer-3090,  CUDA 12.8 or newer
#   blackwell  RTX 5090 (sm_120)                  upstream NInfer, CUDA 13.x
#
#   scripts/install-ninfer.sh [--flavor volta|ampere|blackwell] [--arch 80|86|89] [--dest DIR] [--cuda DIR]
#                             [--commit SHA] [--jobs N] [--link FILE]
#
# The flavours and their pinned commits are the table NINFER_FLAVORS in packages/shared/src/gpu-support.ts: change
# both together. It never uses sudo: missing system packages are listed with the command to install them. With
# --link, FILE becomes a link to the built binary (the installer passes <runtime>/bin/ninfer-serve).
set -euo pipefail

FLAVOR="volta"
ARCH=""
DEST=""
CUDA_DIR=""
COMMIT=""
JOBS=2
LINK=""

while [ $# -gt 0 ]; do
  case "$1" in
    --flavor) FLAVOR="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --dest) DEST="$2"; shift 2 ;;
    --cuda) CUDA_DIR="$2"; shift 2 ;;
    --commit) COMMIT="$2"; shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    --link) LINK="$2"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
fail() { printf 'install-ninfer: %s\n' "$*" >&2; exit 1; }

case "$FLAVOR" in
  volta)
    REPO_URL="https://github.com/drcain1/ninfer-volta.git"
    # Tested with Moon-Pie's NInfer engine (9 Dec 2026).
    PIN="ccad49ba1236aeff0fc82e5d806bde1aa9250775"
    CUDA_OK="12.8 12.9"; CUDA_WHY="CUDA 13 cannot build for V100"
    CANDIDATES="/usr/local/cuda-12.9 /usr/local/cuda-12.8 $HOME/cuda-12.9 $HOME/cuda-12.8"
    BUILD_DIR="build/v100-release"
    ;;
  ampere)
    REPO_URL="https://github.com/Don-Chad/ninfer-3090.git"
    PIN="115dee6b4d2df1c2d491da498515bdeb4f7e3f01"
    CUDA_OK="12.8 12.9 13.0 13.1 13.2 13.3 13.4"; CUDA_WHY="ninfer-3090 needs CUDA 12.8 or newer"
    CANDIDATES="/usr/local/cuda $HOME/cuda-13.1 $HOME/cuda-12.9 $HOME/cuda-12.8 /usr/local/cuda-13.1 /usr/local/cuda-12.9 /usr/local/cuda-12.8"
    ARCH="${ARCH:-86}"
    case "$ARCH" in 80|86|89) ;; *) fail "--arch must be 80, 86 or 89 for ampere (compute capability without the dot)" ;; esac
    BUILD_DIR="build-sm$ARCH"
    ;;
  blackwell)
    REPO_URL="https://github.com/Neroued/ninfer.git"
    PIN="dc60e8e94c3562386389b3ded024223e7000ffd1"
    CUDA_OK="13.0 13.1 13.2 13.3 13.4 13.5"; CUDA_WHY="sm_120a needs CUDA 13 (13.4 validated upstream)"
    CANDIDATES="/usr/local/cuda /usr/local/cuda-13.4 $HOME/cuda-13.4 /usr/local/cuda-13.2 $HOME/cuda-13.2"
    BUILD_DIR="build/rtx5090-release"
    ;;
  *) fail "--flavor must be volta, ampere or blackwell" ;;
esac
COMMIT="${COMMIT:-$PIN}"
DEST="${DEST:-$HOME/ninfer-$FLAVOR}"

if [ -z "$CUDA_DIR" ]; then
  for candidate in $CANDIDATES; do
    [ -x "$candidate/bin/nvcc" ] || continue
    version="$("$candidate/bin/nvcc" --version | sed -n 's/.*release \([0-9]*\.[0-9]*\).*/\1/p')"
    case " $CUDA_OK " in *" $version "*) CUDA_DIR="$candidate"; break ;; esac
  done
fi
[ -n "$CUDA_DIR" ] && [ -x "$CUDA_DIR/bin/nvcc" ] || fail "no CUDA toolkit of version $CUDA_OK found ($CUDA_WHY). Install it side by side (the runfile with --toolkit --silent --toolkitpath=\$HOME/cuda-X.Y needs no sudo) and pass --cuda DIR."
NVCC_VERSION="$("$CUDA_DIR/bin/nvcc" --version | sed -n 's/.*release \([0-9]*\.[0-9]*\).*/\1/p')"
case " $CUDA_OK " in
  *" $NVCC_VERSION "*) ;;
  *) fail "$CUDA_DIR has CUDA $NVCC_VERSION; the $FLAVOR build needs one of: $CUDA_OK ($CUDA_WHY)" ;;
esac
say "CUDA $NVCC_VERSION at $CUDA_DIR"

missing=()
for tool in git cmake ninja pkg-config g++; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
if command -v cmake >/dev/null 2>&1; then
  cmake_version="$(cmake --version | sed -n '1s/[^0-9]*\([0-9]*\.[0-9]*\).*/\1/p')"
  if [ "$(printf '%s\n3.28\n' "$cmake_version" | sort -V | head -1)" != "3.28" ]; then missing+=("cmake>=3.28 (have $cmake_version; pip install --user cmake works without sudo)"); fi
fi
if command -v pkg-config >/dev/null 2>&1; then
  libs="libcurl libavformat libavcodec libswscale libavutil"
  [ "$FLAVOR" = ampere ] || libs="$libs liburing hwloc libjpeg"
  for lib in $libs; do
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
say "$FLAVOR NInfer at $(git rev-parse --short HEAD)"

say "configuring ($BUILD_DIR)"
case "$FLAVOR" in
  volta) cmake --preset v100-release -DCMAKE_CUDA_COMPILER="$CUDA_DIR/bin/nvcc" -DNINFER_ENABLE_DISTRIBUTED=OFF ;;
  ampere) cmake -S . -B "$BUILD_DIR" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_CUDA_COMPILER="$CUDA_DIR/bin/nvcc" -DCMAKE_CUDA_ARCHITECTURES="$ARCH" -DNINFER_BUILD_APPS=ON -DBUILD_TESTING=OFF -DNINFER_BUILD_BENCHMARKS=OFF ;;
  blackwell) cmake --preset rtx5090-release -DCMAKE_CUDA_COMPILER="$CUDA_DIR/bin/nvcc" ;;
esac
say "building with $JOBS jobs (CUDA templates are large: about 2 jobs per 32 GiB of RAM)"
cmake --build "$BUILD_DIR" --parallel "$JOBS" --target ninfer-serve

BIN="$DEST/$BUILD_DIR/apps/ninfer-serve"
[ -x "$BIN" ] || BIN="$(find "$DEST/$BUILD_DIR" -type f -name ninfer-serve -perm -u+x | head -n1)"
[ -n "$BIN" ] && [ -x "$BIN" ] || fail "the build finished without ninfer-serve"
"$BIN" --help >/dev/null || fail "$BIN does not start (missing shared libraries? try: ldd $BIN)"
say "built $BIN"
if [ -n "$LINK" ]; then
  mkdir -p "$(dirname "$LINK")"
  ln -sfn "$BIN" "$LINK"
  say "linked $LINK"
fi
echo
echo "Next: set settings.llm.ninfer_binary to ${LINK:-$BIN}, and add a model with engine \"ninfer\" (docs/NINFER.md)."
echo "io_uring must be allowed (sysctl kernel.io_uring_disabled=0) for the disk n-gram table."
