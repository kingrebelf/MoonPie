#!/bin/bash
# llama-server for the Tesla M10 (Maxwell, sm_50) and V100 (sm_70), CUDA 12.9, Moon-Pie's pinned commit.
# Separate build dir: /data/llama.cpp/build-m10 (the V100-only build in build/ is left alone).
set -euo pipefail
CUDA=/data/cuda-12.9; L=/data/llama.cpp; B=$L/build-m10
git -C $L rev-parse HEAD
export PATH=$CUDA/bin:$PATH CUDACXX=$CUDA/bin/nvcc
cmake -S $L -B $B -G Ninja -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF \
  -DGGML_CUDA=ON "-DCMAKE_CUDA_ARCHITECTURES=50;70" -DCMAKE_CUDA_COMPILER=$CUDA/bin/nvcc \
  -DCMAKE_CUDA_FLAGS=-Wno-deprecated-gpu-targets \
  "-DCMAKE_EXE_LINKER_FLAGS=-Wl,-rpath,$CUDA/lib64" "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,-rpath,$CUDA/lib64"
cmake --build $B --config Release -j 48 --target llama-server llama-bench
$B/bin/llama-server --version 2>&1 | tail -4
echo "BUILD M10 DONE"
