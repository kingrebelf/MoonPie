"""Chatterbox throughput benchmark (one process; chatterbox_throughput.sh runs several at once). Loads, warms, waits for <dir>/go, speaks the sentences, writes results.

usage: chatterbox_throughput.py <outdir> <worker_index> <mode: base|fast|loop|loop16> [n_sentences]

base: stock chatterbox; fast: the worker's speed patches; loop: those plus the fast token loop (cb_fast.py,
MOONPIE_VOICE_CB_FAST=1); loop16: that loop with the backbone in fp16 (MOONPIE_VOICE_CB_FP16=1).
"""
import json, os, sys, time
from pathlib import Path

out, idx, mode = Path(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
n = int(sys.argv[4]) if len(sys.argv) > 4 else 8
out.mkdir(parents=True, exist_ok=True)

SENTENCES = [
    "The morning train pulled into the station just after seven, and the platform filled with people carrying coffee, umbrellas, and the quiet look of anyone who has not quite woken up yet. Nobody spoke much.",
    "When you install the software for the first time, the setup program checks your graphics card, downloads the models you picked, and asks where you would like to keep the files you make later on.",
    "My grandmother kept a small garden behind the house, with tomatoes along the fence and a row of sunflowers that grew taller than the shed. Every summer she gave half the harvest away to the neighbours.",
    "Please remember that the office will be closed on Friday for maintenance. If you need anything urgently, send an email before Thursday evening and someone from the support team will get back to you.",
    "The storm arrived faster than anyone expected. Within twenty minutes the sky had turned dark green, the wind was bending the old oak trees, and the first heavy drops of rain were hitting the windows.",
    "To make the sauce, melt the butter slowly over low heat, then add the garlic and stir for about a minute. Pour in the cream, season with salt and pepper, and let it simmer until it thickens slightly.",
    "Scientists studying the deep ocean have found creatures that make their own light, living thousands of metres below the surface where sunlight never reaches and the water is close to freezing all year.",
    "Thank you all for coming tonight. This project took three years, a lot of late evenings, and more coffee than I would like to admit, but seeing everyone here makes every single one of those hours worth it.",
    "The library on the corner has been there for more than a century. Its wooden shelves creak, the reading room smells of old paper, and the librarian still knows most of the regular visitors by name.",
    "If the engine light comes on while you are driving, pull over somewhere safe, turn off the car, and check the oil level. If the light stays on after restarting, it is best to call for roadside help.",
]

os.environ.setdefault("HF_HUB_OFFLINE", "1")
import torch, torchaudio  # noqa: E402
from chatterbox.tts import ChatterboxTTS  # noqa: E402

if mode in ("loop", "loop16"):
    os.environ["MOONPIE_VOICE_CB_FAST"] = "1"
    os.environ["MOONPIE_VOICE_CB_FP16"] = "1" if mode == "loop16" else "0"
if mode != "base":   # the worker's own speed patches (attention weights off for English, no per-token progress bar)
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "workers" / "voice"))
    from cb_engine import speed_patches
    speed_patches()

t0 = time.time()
model = ChatterboxTTS.from_pretrained(device="cuda")
with torch.no_grad():
    model.generate("Ready.")
load_s = time.time() - t0
(out / f"ready.{idx}").write_text("1")
while not (out / "go").exists():
    time.sleep(0.05)

rows = []
torch.cuda.reset_peak_memory_stats()
t_start = time.time()
for i in range(n):
    text = SENTENCES[(i + idx) % len(SENTENCES)]
    torch.manual_seed(1000 + i)
    torch.cuda.manual_seed_all(1000 + i)
    t = time.time()
    with torch.no_grad():
        wav = model.generate(text, exaggeration=0.5, cfg_weight=0.5, temperature=0.8)
    torch.cuda.synchronize()
    dt = time.time() - t
    audio_s = wav.shape[-1] / model.sr
    name = f"w{idx}_s{i}.wav"
    torchaudio.save(str(out / name), wav.cpu(), model.sr)
    rows.append({"i": i, "text": text, "wav": name, "gen_s": round(dt, 3), "audio_s": round(audio_s, 3)})
total = time.time() - t_start
res = {
    "worker": idx, "mode": mode, "load_s": round(load_s, 1), "wall_s": round(total, 2),
    "audio_s": round(sum(r["audio_s"] for r in rows), 2),
    "peak_vram_gb": round(torch.cuda.max_memory_allocated() / 2**30, 2),
    "rows": rows,
}
(out / f"result.{idx}.json").write_text(json.dumps(res, indent=1))
print(json.dumps({k: v for k, v in res.items() if k != "rows"}))
