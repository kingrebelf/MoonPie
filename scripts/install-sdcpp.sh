#!/usr/bin/env bash
# Build stable-diffusion.cpp's sd-cli for the image-sdcpp worker (docs/GPU-SUPPORT.md): FLUX.2 Klein image generation
# on GPUs PyTorch cannot use (AMD RX 400 series and newer, Vega, RDNA, Intel Arc, older NVIDIA cards).
#
#   scripts/install-sdcpp.sh [--backend vulkan|rocm|cuda|cpu] [--dest DIR] [--home DATA_DIR] [--gfx gfx1100] [--jobs N]
#
# Default backend: vulkan. It never uses sudo: missing system packages are listed with the command to install them.
# The binary is linked to DATA_DIR/runtime/bin/sd-cli, where the worker's manifest looks for it.
set -euo pipefail

REPO_URL="https://github.com/leejet/stable-diffusion.cpp.git"
# Tested with Moon-Pie's image-sdcpp worker (10 Dec 2026). Change it only together with workers/image-sdcpp.
COMMIT="1f843098c1f25f432846aa7e4fc11011b53ff51c"
BACKEND="vulkan"
DEST="${HOME}/.local/share/moonpie/stable-diffusion.cpp"
DATA="${MOONPIE_HOME:-$HOME/moonpie-data}"
GFX=""
JOBS="$(nproc 2>/dev/null || echo 4)"
DRY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --backend) BACKEND="$2"; shift 2 ;;
    --dest) DEST="$2"; shift 2 ;;
    --home) DATA="$2"; shift 2 ;;
    --gfx) GFX="$2"; shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    --commit) COMMIT="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
fail() { printf 'install-sdcpp: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

case "$BACKEND" in
  vulkan) FLAGS=(-DSD_VULKAN=ON) ;;
  rocm) FLAGS=(-DSD_HIPBLAS=ON -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++); [ -n "$GFX" ] && FLAGS+=("-DGPU_TARGETS=$GFX") ;;
  cuda) FLAGS=(-DSD_CUDA=ON) ;;
  cpu) FLAGS=() ;;
  *) fail "--backend must be vulkan, rocm, cuda or cpu" ;;
esac

missing=()
for tool in git cmake g++; do have "$tool" || missing+=("$tool"); done
if [ "$BACKEND" = vulkan ]; then
  have glslc || missing+=("glslc")
  { [ -e /usr/include/vulkan/vulkan.h ] || [ -n "${VULKAN_SDK:-}" ]; } || missing+=("libvulkan-dev")
fi
if [ "$BACKEND" = rocm ]; then
  { have hipconfig || [ -x /opt/rocm/bin/hipconfig ]; } || missing+=("ROCm (hipconfig)")
  export PATH="/opt/rocm/bin:/opt/rocm/llvm/bin:$PATH"
fi
if [ "$BACKEND" = cuda ]; then have nvcc || [ -x /usr/local/cuda/bin/nvcc ] || missing+=("nvcc (CUDA toolkit)"); export PATH="/usr/local/cuda/bin:$PATH"; fi
if [ ${#missing[@]} -gt 0 ]; then
  printf 'install-sdcpp: missing: %s\n' "${missing[*]}" >&2
  case "$BACKEND" in
    vulkan) echo 'On Ubuntu: sudo apt-get install git cmake build-essential libvulkan-dev glslc spirv-headers mesa-vulkan-drivers' >&2 ;;
    rocm) echo 'Install ROCm from AMD (https://rocm.docs.amd.com), or use --backend vulkan, which needs no ROCm.' >&2 ;;
    *) echo 'On Ubuntu: sudo apt-get install git cmake build-essential' >&2 ;;
  esac
  exit 1
fi

if [ "$DRY" -eq 1 ]; then
  say "would build $REPO_URL at $COMMIT into $DEST with ${FLAGS[*]:-the CPU backend} and link $DATA/runtime/bin/sd-cli"
  exit 0
fi

if [ ! -d "$DEST/.git" ]; then
  say "cloning $REPO_URL into $DEST"
  mkdir -p "$(dirname "$DEST")"
  git clone --filter=blob:none "$REPO_URL" "$DEST"
fi
cd "$DEST"
git fetch --quiet origin "$COMMIT" 2>/dev/null || git fetch --quiet origin
git checkout --quiet --detach "$COMMIT"
git submodule update --init --depth 1 ggml
say "stable-diffusion.cpp at $(git rev-parse --short HEAD), backend $BACKEND"

BUILD="build-$BACKEND"
cmake -S . -B "$BUILD" -DCMAKE_BUILD_TYPE=Release -DSD_WEBP=OFF -DSD_WEBM=OFF -DSD_OPENSSL=OFF ${FLAGS[@]+"${FLAGS[@]}"}
cmake --build "$BUILD" --target sd-cli --parallel "$JOBS"

BIN="$(find "$DEST/$BUILD" -type f -name sd-cli -perm -u+x | head -n1)"
[ -n "$BIN" ] || fail "the build finished without sd-cli"
"$BIN" --version >/dev/null 2>&1 || "$BIN" --help >/dev/null 2>&1 || fail "$BIN does not start (missing shared libraries? try: ldd $BIN)"
mkdir -p "$DATA/runtime/bin"
ln -sfn "$BIN" "$DATA/runtime/bin/sd-cli"
say "built $BIN"
say "linked $DATA/runtime/bin/sd-cli"
if [ "$BACKEND" = vulkan ]; then
  "$BIN" --list-devices 2>/dev/null | sed 's/^/    /' || true
fi
