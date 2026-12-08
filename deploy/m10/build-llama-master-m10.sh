#!/bin/bash
# llama.cpp master (has Qwen4: PR #33626 and --ple) for M10 (sm_50) + V100 (sm_70), CUDA 12.9, in /data/llama.cpp-master.
set -euo pipefail
CUDA=/data/cuda-12.9; L=/data/llama.cpp-master; B=$L/build
[ -d $L/.git ] || { echo "no checkout at $L"; exit 1; }
git -C $L log -1 --format='%h %cd %s'
export PATH=$CUDA/bin:$PATH CUDACXX=$CUDA/bin/nvcc
cmake -S $L -B $B -G Ninja -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF \
  -DGGML_CUDA=ON "-DCMAKE_CUDA_ARCHITECTURES=50;70" -DCMAKE_CUDA_COMPILER=$CUDA/bin/nvcc \
  -DCMAKE_CUDA_FLAGS=-Wno-deprecated-gpu-targets \
  "-DCMAKE_EXE_LINKER_FLAGS=-Wl,-rpath,$CUDA/lib64" "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,-rpath,$CUDA/lib64"
cmake --build $B --config Release -j 48 --target llama-server llama-bench
$B/bin/llama-server --version 2>&1 | tail -3
echo "BUILD MASTER DONE"
