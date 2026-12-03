"""Fine-tune Seed-VC's 44.1 kHz singing model on one person's recordings (a Moon-Pie voice profile).

Runs as a child process of the music-voice worker (op `finetune`), in the same env, on the worker's GPU:

  python finetune.py --data <dir of wav clips, 1-30 s each> --out <dir> --steps 600 --models <models dir> \
                     --source <seed-vc checkout> [--batch 2]

It uses Seed-VC's own trainer (`train.py` of the checkout, GPL-3.0, not vendored here) with every model it would
fetch from the Hugging Face hub mapped to the local copies the worker already uses, plus the two files only training
needs (OpenVoice V2's tone-colour converter, MIT, and Seed-VC's speaker table `se_db.pt`, used to make timbre-shifted
copies of the clips so the model learns the voice rather than the clip). Nothing is downloaded at run time.

Progress goes to stdout as JSON lines: {"step": n, "steps": N, "loss": x} and finally {"done": true, "checkpoint":
path, "seconds": s}. Creating the file <out>/STOP stops the run early; the model so far is still saved.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

DIT = "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth"
CONFIG = "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml"
#: Free GPU memory (GB) a run at batch size 2 needs: 9.4 GB measured, plus margin.
NEED_GB = 10.5


def local_files(models: Path) -> dict[tuple[str, str], object]:
    """Seed-VC's hub lookups (repo, file) -> the local copies."""
    ft = models / "finetune"
    return {
        ("Plachta/Seed-VC", DIT): str(models / "seed-vc" / DIT),
        ("funasr/campplus", "campplus_cn_common.bin"): str(models / "campplus" / "campplus_cn_common.bin"),
        ("lj1995/VoiceConversionWebUI", "rmvpe.pt"): str(models / "rmvpe" / "rmvpe.pt"),
        ("myshell-ai/OpenVoiceV2", "converter/checkpoint.pth"): (str(ft / "converter" / "checkpoint.pth"),
                                                                 str(ft / "converter" / "config.json")),
        ("Plachta/Seed-VC", "se_db.pt"): str(ft / "se_db.pt"),
    }


def missing_files(models: Path) -> list[str]:
    out = []
    for value in local_files(models).values():
        for path in value if isinstance(value, tuple) else (value,):
            if not Path(path).exists():
                out.append(str(path))
    for path in (models / "seed-vc" / CONFIG, models / "whisper-small" / "config.json",
                 models / "bigvgan_v2_44khz_128band_512x" / "bigvgan_generator.pt"):
        if not path.exists():
            out.append(str(path))
    return out


def install_dac_stub() -> None:
    """Seed-VC's length_regulator imports descript-audio-codec at module level but never builds it for this model
    (the worker's `_install_dac_stub`, repeated here so this child process does not import the worker)."""
    import types
    if "dac.nn.quantize" in sys.modules:
        return
    dac, nn, quantize = types.ModuleType("dac"), types.ModuleType("dac.nn"), types.ModuleType("dac.nn.quantize")

    class VectorQuantize:
        def __init__(self, *args, **kwargs):
            raise RuntimeError("descript-audio-codec VectorQuantize is not installed")

    quantize.VectorQuantize = VectorQuantize
    dac.nn, nn.quantize = nn, quantize
    sys.modules.update({"dac": dac, "dac.nn": nn, "dac.nn.quantize": quantize})


def emit(**row) -> None:
    print(json.dumps(row), flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--models", required=True)
    ap.add_argument("--source", required=True)
    ap.add_argument("--steps", type=int, default=600)
    ap.add_argument("--batch", type=int, default=2)
    args = ap.parse_args()
    models, out, source = Path(args.models), Path(args.out), Path(args.source)
    missing = missing_files(models)
    if missing:
        emit(error="missing model files: " + ", ".join(missing))
        return 2
    out.mkdir(parents=True, exist_ok=True)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    sys.path.insert(0, str(source))
    cwd = os.getcwd()
    os.chdir(source)   # the trainer reads configs/hifigan.yml and module files relative to the checkout
    try:
        import yaml
        import torch
        # Training needs about 9.4 GB on top of what the worker holds (measured at batch 2 on a V100); the pool
        # reserved only the worker's inference memory, so check before taking it from other models on this GPU.
        free, _total = torch.cuda.mem_get_info()
        need = NEED_GB * (args.batch / 2) ** 0.5
        if free < need * 2 ** 30:
            emit(error=f"not enough free GPU memory to train ({free / 2 ** 30:.1f} GB free, about {need:.0f} GB "
                       "needed); try again when the GPU is less busy")
            return 3
        install_dac_stub()
        import train as seedvc_train   # Seed-VC's train.py (sets HF_HUB_CACHE, imports its modules)

        files = local_files(models)

        def local(repo_id, model_filename, config_filename=None):
            key = (repo_id, model_filename)
            if key not in files:
                raise RuntimeError(f"finetune: no local copy of {repo_id}/{model_filename}")
            return files[key]

        seedvc_train.load_custom_model_from_hf = local
        config = yaml.safe_load((models / "seed-vc" / CONFIG).read_text())
        config["log_dir"] = str(out.parent)
        config["model_params"]["speech_tokenizer"]["name"] = str(models / "whisper-small")
        config["model_params"]["vocoder"]["name"] = str(models / "bigvgan_v2_44khz_128band_512x")
        run_config = out.parent / f".{out.name}.{CONFIG}"
        run_config.write_text(yaml.safe_dump(config))

        trainer = seedvc_train.Trainer(config_path=str(run_config), pretrained_ckpt_path=str(models / "seed-vc" / DIT),
                                       data_dir=str(Path(args.data).resolve()), run_name=out.name,
                                       batch_size=args.batch, num_workers=0, steps=args.steps,
                                       save_interval=10 ** 9, max_epochs=100000, device="cuda:0")
        stop = out / "STOP"
        started = time.time()
        step_fn = trainer.train_one_step

        def step(batch):
            if stop.exists():
                trainer.iters = trainer.max_steps   # the loop saves the final model and ends
            loss = step_fn(batch)
            if trainer.iters % 10 == 0 or trainer.iters + 1 >= trainer.max_steps:
                emit(step=int(trainer.iters) + 1, steps=int(trainer.max_steps), loss=round(float(loss), 4),
                     seconds=round(time.time() - started, 1))
            return loss

        trainer.train_one_step = step
        trainer.train()
        checkpoint = out / "ft_model.pth"
        # Keep only what inference loads (the DiT and the length regulator), in half the size.
        state = torch.load(checkpoint, map_location="cpu", weights_only=True)
        slim = {"net": {k: {n: t.half() if t.is_floating_point() else t for n, t in v.items()}
                        for k, v in state["net"].items() if k in ("cfm", "length_regulator")}}
        torch.save(slim, out / "voice_model.pth")
        checkpoint.unlink()
        for leftover in out.glob("DiT_epoch_*.pth"):
            leftover.unlink()
        run_config.unlink(missing_ok=True)
        emit(done=True, checkpoint=str(out / "voice_model.pth"), steps=int(trainer.iters),
             seconds=round(time.time() - started, 1))
        return 0
    finally:
        os.chdir(cwd)


if __name__ == "__main__":
    sys.exit(main())
