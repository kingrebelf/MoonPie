#!/bin/bash
# usage: run.sh <label> <procs> <mode> [n_sentences]   -- runs on one idle GPU (GPU, default 3); VOICE_ENV = the voice environment
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
LABEL=$1 P=$2 MODE=$3 N=${4:-8}
OUT=${OUT_DIR:-/tmp/chatterbox-throughput}/$LABEL
rm -rf "$OUT"; mkdir -p "$OUT"
E=${VOICE_ENV:?set VOICE_ENV to the voice worker environment}
SP=$E/lib/python3.11/site-packages
export CUDA_DEVICE_ORDER=PCI_BUS_ID CUDA_VISIBLE_DEVICES=${GPU:-3} HF_HOME=${HF_HOME:-$HOME/.cache/huggingface} HF_HUB_OFFLINE=1
export LD_LIBRARY_PATH=$SP/nvidia/cublas/lib:$SP/nvidia/cudnn/lib
cd "$OUT"
for i in $(seq 0 $((P - 1))); do
  "$E/bin/python" -I "$HERE/chatterbox_throughput.py" "$OUT" "$i" "$MODE" "$N" >"$OUT/log.$i" 2>&1 &
done
for _ in $(seq 1 600); do
  [ "$(ls "$OUT"/ready.* 2>/dev/null | wc -l)" -ge "$P" ] && break
  if ! jobs -r | grep -q .; then echo "workers died"; tail -5 "$OUT"/log.*; exit 1; fi
  sleep 1
done
nvidia-smi dmon -i ${GPU:-3} -s um -d 1 >"$OUT/dmon.txt" &
DM=$!
touch "$OUT/go"
wait $(jobs -p | grep -v "^$DM$")
kill $DM 2>/dev/null
"$E/bin/python" -I - "$OUT" "$P" <<'EOF'
import json, sys, statistics
out, p = sys.argv[1], int(sys.argv[2])
rs = [json.load(open(f"{out}/result.{i}.json")) for i in range(p)]
wall = max(r["wall_s"] for r in rs); audio = sum(r["audio_s"] for r in rs)
sm = [int(l.split()[1]) for l in open(f"{out}/dmon.txt") if l.strip() and not l.startswith("#") and l.split()[1].isdigit()]
print(json.dumps({"procs": p, "mode": rs[0]["mode"], "wall_s": wall, "audio_s": round(audio, 1),
  "audio_per_wall_s": round(audio / wall, 3), "per_proc_rtf": [round(r["wall_s"] / r["audio_s"], 2) for r in rs],
  "peak_vram_gb_each": [r["peak_vram_gb"] for r in rs], "gpu_util_mean": round(statistics.mean(sm), 1) if sm else None}))
EOF
