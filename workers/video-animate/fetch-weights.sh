#!/usr/bin/env bash
# Download (or resume) the Wan 2.2 Animate weights the video-animate worker needs, with a speed limit.
#
#   workers/video-animate/fetch-weights.sh <dest dir> [total rate in KiB/s, default 5000] [connections: 1 or 2, default 2]
#
# Files, revision and sha256 come from manifest.json next to this script. Every file is resumed (curl -C -),
# checked against its sha256 and only then renamed from <name>.part. Run it again to continue after a stop.
# text_encoder/, tokenizer/ and vae/ are not fetched: the worker shares them with the video worker.
set -euo pipefail

dest=${1:?usage: fetch-weights.sh <dest dir> [KiB/s] [connections]}
rate=${2:-5000}
lanes=${3:-2}
here=$(cd "$(dirname "$0")" && pwd)
repo=Wan-AI/Wan2.2-Animate-14B-Diffusers
revision=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["downloads"][0]["revision"])' "$here/manifest.json")
small=(model_index.json scheduler/scheduler_config.json transformer/config.json
  transformer/diffusion_pytorch_model.safetensors.index.json image_encoder/config.json
  image_processor/preprocessor_config.json image_processor/merges.txt image_processor/special_tokens_map.json
  image_processor/tokenizer.json image_processor/tokenizer_config.json image_processor/vocab.json)

fetch() { # fetch <KiB/s> <file> <sha256 or ->
  local limit=$1 file=$2 sha=$3 out="$dest/$2"
  mkdir -p "$(dirname "$out")"
  if [ -f "$out" ] && { [ "$sha" = "-" ] || [ "$(sha256sum "$out" | cut -d' ' -f1)" = "$sha" ]; }; then
    echo "ok (present) $file"
    return 0
  fi
  local try
  for try in 1 2 3 4 5 6; do
    if curl -sS -L --fail -C - --limit-rate "${limit}k" --retry 5 --retry-delay 10 -o "$out.part" \
      "https://huggingface.co/$repo/resolve/$revision/$file"; then
      break
    fi
    echo "retry $try: $file" >&2
    sleep 15
  done
  if [ "$sha" != "-" ] && [ "$(sha256sum "$out.part" | cut -d' ' -f1)" != "$sha" ]; then
    echo "sha256 mismatch: $file (kept as $out.part)" >&2
    return 1
  fi
  mv "$out.part" "$out"
  echo "ok $file"
}

lane() { # lane <KiB/s> <lane number>: every <lanes>-th large file
  local limit=$1 mine=$2 n=0 file sha
  while read -r file sha; do
    if [ $((n % lanes)) -eq "$mine" ]; then fetch "$limit" "$file" "$sha"; fi
    n=$((n + 1))
  done < <(python3 -c 'import json,sys
for name, sha in sorted(json.load(open(sys.argv[1]))["downloads"][0]["sha256"].items()): print(name, sha)' "$here/manifest.json")
}

for file in "${small[@]}"; do fetch "$rate" "$file" -; done
if [ "$lanes" -le 1 ]; then
  lanes=1
  lane "$rate" 0
else
  lanes=2
  lane $((rate / 2)) 0 &
  first=$!
  lane $((rate / 2)) 1 &
  second=$!
  wait "$first"
  wait "$second"
fi
echo "all files present in $dest"
