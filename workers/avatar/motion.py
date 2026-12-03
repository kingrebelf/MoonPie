#!/usr/bin/env python3
"""Gives a still portrait life: a short looping clip with blinks, breathing and slight head movement, in several
facial expressions. Uses LivePortrait's retargeting controls (no driving video).

Ported unchanged in behaviour from the legacy ai3d/avatar/make_motion.py. It is NOT a worker: the avatar
worker runs it as a one-shot subprocess with the avatar-motion environment's Python (a third environment: LivePortrait
needs torch 2.3 and onnxruntime-gpu, MuseTalk needs torch 2.0.1 and mmpose) and cwd = the LivePortrait source tree:

    <avatar-motion>/bin/python motion.py --source portrait.png --out DIR [--variants neutral,happy,...]
                                         [--seconds 6] [--seed 1] [--max-side 640]

Writes DIR/<variant>.mp4 at 25 fps and prints one line per finished variant ("<name>: <n> frames in <s>s"), which
the worker turns into progress. Each clip starts and ends on the same pose, so it loops without a jump.
It inherits the worker's CUDA_VISIBLE_DEVICES, so it runs on the same GPU as the worker, next to the loaded models.
"""
from __future__ import annotations
import argparse, signal, subprocess, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))
from moonpie_worker import sysutil  # noqa: E402  (standard library only: this environment has no starlette)

import cv2  # noqa: E402
import numpy as np  # noqa: E402
import torch  # noqa: E402

FPS = 25
# Expression = fixed offsets on LivePortrait's controls. The mouth itself is repainted by the lip-sync model while
# speaking, so expressions live mostly in the eyes, brows, cheeks and head angle.
VARIANTS = {
    "neutral": {},
    "happy": {"smile": 0.8, "eyebrow": 4.0, "eye": 0.9, "sway": 1.25},
    "serious": {"smile": -0.15, "eyebrow": -13.0, "pitch": -1.5, "sway": 0.7},
    "surprised": {"eyebrow": 17.0, "eye": 1.32, "pitch": 1.0, "smile": 0.1},
    "sad": {"smile": -0.3, "eyebrow": 5.0, "eye": 0.82, "pitch": -4.0, "gaze_y": -9.0, "sway": 0.6},
}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--variants", default=",".join(VARIANTS))
    ap.add_argument("--seconds", type=float, default=6.0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--max-side", type=int, default=640)
    a = ap.parse_args()
    sysutil.die_with_parent(signal.SIGKILL)   # never outlive the worker that started this (it would keep VRAM)

    sys.path.insert(0, ".")
    from src.config.inference_config import InferenceConfig
    from src.config.crop_config import CropConfig
    from src.live_portrait_pipeline import LivePortraitPipeline
    from src.utils.camera import get_rotation_matrix
    from src.utils.crop import prepare_paste_back, paste_back
    from src.utils.io import load_image_rgb, resize_to_limit
    from src.utils.retargeting_utils import calc_eye_close_ratio

    cfg = InferenceConfig()
    pipe = LivePortraitPipeline(inference_cfg=cfg, crop_cfg=CropConfig())
    w, dev = pipe.live_portrait_wrapper, pipe.live_portrait_wrapper.device

    img = resize_to_limit(load_image_rgb(a.source), cfg.source_max_dim, cfg.source_division)
    crop = pipe.cropper.crop_source_image(img, pipe.cropper.crop_cfg)
    if crop is None:
        sys.exit("No face found in the picture")
    lmk = crop["lmk_crop"]
    src = w.prepare_source(crop["img_crop_256x256"])
    info = w.get_kp_info(src)
    f_s = w.extract_feature_3d(src)
    x_s = w.transform_keypoint(info)
    mask = prepare_paste_back(cfg.mask_crop, crop["M_c2o"], dsize=(img.shape[1], img.shape[0]))
    eye_open = float(calc_eye_close_ratio(lmk[None]).mean())

    n = int(round(a.seconds * FPS))
    t = np.arange(n) / FPS
    rng = np.random.default_rng(a.seed)

    def wave(amp: float, ks=(1, 2, 3)) -> np.ndarray:   # whole cycles only, so frame n equals frame 0
        return sum(amp / (i + 1) * np.sin(2 * np.pi * k * t / a.seconds + rng.uniform(0, 2 * np.pi))
                   for i, k in enumerate(ks))
    pitch, yaw, roll = wave(0.9), wave(1.5), wave(0.6)
    breathe = 0.004 * np.sin(2 * np.pi * 2 * t / a.seconds + rng.uniform(0, 2 * np.pi))
    gaze_x = wave(1.2, ks=(1, 3))
    blink = np.zeros(n)   # 0 open .. 1 closed: close in 80 ms, stay 40 ms, open in 160 ms
    for centre in np.linspace(0, a.seconds, 3, endpoint=False)[:2] + a.seconds / 5 + rng.uniform(-0.35, 0.35, 2):
        d = t - centre
        blink = np.maximum(blink, np.clip(np.where(d < 0, 1 + (d + 0.02) / 0.08, 1 - (d - 0.02) / 0.16), 0, 1))

    h, wd = img.shape[:2]
    k = min(1.0, a.max_side / max(h, wd))
    ow, oh = int(wd * k) // 2 * 2, int(h * k) // 2 * 2
    for name in [v for v in a.variants.split(",") if v in VARIANTS]:
        v = VARIANTS[name]
        t0 = time.time()
        enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-protocol_whitelist", "file,pipe,fd", "-f", "rawvideo",
                                "-pix_fmt", "rgb24", "-s", f"{ow}x{oh}", "-r", str(FPS), "-i", "-", "-c:v", "libx264",
                                "-preset", "medium", "-crf", "10", "-pix_fmt", "yuv420p", f"{a.out}/{name}.mp4"],
                               stdin=subprocess.PIPE)
        sway = v.get("sway", 1.0)
        with torch.no_grad():
            r_s = get_rotation_matrix(info["pitch"], info["yaw"], info["roll"])
            for i in range(n):
                r_d = get_rotation_matrix(info["pitch"] + v.get("pitch", 0) + sway * pitch[i],
                                          info["yaw"] + sway * yaw[i], info["roll"] + sway * roll[i])
                r_new = (r_d @ r_s.permute(0, 2, 1)) @ r_s
                d = info["exp"].clone()
                smile, brow = v.get("smile", 0.0), v.get("eyebrow", 0.0)
                gx, gy = float(gaze_x[i]), v.get("gaze_y", 0.0)
                # the same control formulas as LivePortrait's own retargeting sliders (src/gradio_pipeline.py)
                d[0, 11, 0] += gx * (0.0007 if gx > 0 else 0.001)
                d[0, 15, 0] += gx * (0.001 if gx > 0 else 0.0007)
                d[0, 11, 1] += gy * -0.001 + (-gy / 2) * -0.001
                d[0, 15, 1] += gy * -0.001 + (-gy / 2) * -0.001
                d[0, 13, 1] += (-gy / 2) * 0.0003
                d[0, 16, 1] += (-gy / 2) * 0.0003
                d[0, 20, 1] += smile * -0.01
                d[0, 14, 1] += smile * -0.02
                d[0, 17, 1] += smile * 0.0065
                d[0, 17, 2] += smile * 0.003
                d[0, 13, 1] += smile * -0.00275
                d[0, 16, 1] += smile * -0.00275
                d[0, 3, 1] += smile * -0.0035
                d[0, 7, 1] += smile * -0.0035
                if brow > 0:
                    d[0, 1, 1] += brow * 0.001
                    d[0, 2, 1] += brow * -0.001
                else:
                    d[0, 1, 0] += brow * -0.001
                    d[0, 2, 0] += brow * 0.001
                    d[0, 1, 1] += brow * 0.0003
                    d[0, 2, 1] += brow * -0.0003
                x_d = (1.0 + float(breathe[i])) * info["scale"] * (info["kp"] @ r_new + d) + info["t"]
                target = min(0.8, eye_open * v.get("eye", 1.0)) * (1 - float(blink[i]))
                ratio = w.calc_combined_eye_ratio([[target]], lmk)
                x_d = x_d + w.retarget_eye(x_s, ratio)
                x_d = w.stitching(x_s, x_d)
                out = w.parse_output(w.warp_decode(f_s, x_s, x_d)["out"])[0]
                frame = paste_back(out, crop["M_c2o"], img, mask)
                if k < 1.0:
                    frame = cv2.resize(frame, (ow, oh), interpolation=cv2.INTER_AREA)
                enc.stdin.write(np.ascontiguousarray(frame[:oh, :ow]).tobytes())
        enc.stdin.close()
        if enc.wait():
            sys.exit(f"could not encode {name}")
        print(f"{name}: {n} frames in {time.time() - t0:.1f}s", flush=True)


if __name__ == "__main__":
    main()
