"""After the talking video is made: background, face restoration, upscaling, output size and frame rate.

  background  keep | replace (picture or colour) | blur | green (chroma #00B140): BiRefNet matting (MIT), the mask
              smoothed over time so hair does not flicker
  face        GFPGAN 1.4 (Apache-2.0) on the face only, blended with the original by `strength` so skin keeps its
              texture instead of looking plastic
  upscale     Real-ESRGAN x2plus (BSD-3) when the output is larger than the footage, else Lanczos
"""
from __future__ import annotations

import gc
import os
import sys
import types
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import media as M

GREEN = (64, 177, 0)  # BGR of #00B140


def _torchvision_shim() -> None:
    """basicsr 1.4.2 imports torchvision.transforms.functional_tensor, removed in torchvision 0.17."""
    name = "torchvision.transforms.functional_tensor"
    if name in sys.modules:
        return
    try:
        __import__(name)
    except ImportError:
        from torchvision.transforms import functional as F
        shim = types.ModuleType(name)
        shim.rgb_to_grayscale = F.rgb_to_grayscale  # type: ignore[attr-defined]
        sys.modules[name] = shim


def output_size(aspect: str, short_side: int, src_w: int, src_h: int) -> tuple[int, int]:
    """Even (width, height) for an aspect ("16:9", "9:16", "1:1", "4:5", "source") and the short side in pixels."""
    if aspect == "source":
        ratio = src_w / max(1, src_h)
    else:
        a, b = aspect.split(":")
        ratio = float(a) / float(b)
    if ratio >= 1:
        h = short_side
        w = int(round(h * ratio))
    else:
        w = short_side
        h = int(round(w / ratio))
    return w - w % 2, h - h % 2


def framing_rect(face: tuple[float, float, float, float], frame_w: int, frame_h: int, framing: str, aspect: str) -> tuple[int, int, int, int]:
    """Crop (x, y, w, h) of a frame for a framing, from the clip's median face box (pixels).

    head: the face fills about 45% of the height; half_body: about 15%, face in the upper third; auto/full: the
    largest crop of the asked aspect that keeps the face where it is.
    """
    x0, y0, x1, y1 = face
    fw, fh = max(1.0, x1 - x0), max(1.0, y1 - y0)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    if aspect == "source":
        ratio = frame_w / frame_h
    else:
        a, b = aspect.split(":")
        ratio = float(a) / float(b)
    if framing == "head":
        h = fh / 0.45
    elif framing == "half_body":
        h = fh / 0.15  # face about a seventh of the height: shoulders, chest and hands in view
    else:
        h = float(frame_h)
    w = h * ratio
    if w > frame_w:  # never wider than the frame
        w = float(frame_w)
        h = w / ratio
    if h > frame_h:
        h = float(frame_h)
        w = h * ratio
    top = cy - h * (0.38 if framing == "head" else 0.3 if framing == "half_body" else 0.5)
    left = cx - w / 2
    left = min(max(0.0, left), frame_w - w)
    top = min(max(0.0, top), frame_h - h)
    w_i, h_i = int(w) - int(w) % 2, int(h) - int(h) % 2
    return int(left), int(top), w_i, h_i


class Enhancer:
    def __init__(self, models_dir: str, birefnet_dir: str | None = None, device: str = "cuda:0"):
        self.models_dir = models_dir
        self.birefnet_dir = birefnet_dir
        self.device = device
        self.gfpgan = None
        self.upsampler = None
        self.matting = None

    # ---------------------------------------------------------------------------------------------- models
    def _gfpgan(self):
        if self.gfpgan is None:
            _torchvision_shim()
            from gfpgan import GFPGANer
            # GFPGANer opens its face detector and parser under ./gfpgan/weights (relative to the working directory):
            # build it from the models folder, where those two files are kept.
            here = os.getcwd()
            os.chdir(self.models_dir)
            try:
                self.gfpgan = GFPGANer(model_path=os.path.join(self.models_dir, "GFPGANv1.4.pth"), upscale=1, arch="clean",
                                       channel_multiplier=2, bg_upsampler=None, device=self.device)
            finally:
                os.chdir(here)
        return self.gfpgan

    def _upsampler(self):
        if self.upsampler is None:
            _torchvision_shim()
            from basicsr.archs.rrdbnet_arch import RRDBNet
            from realesrgan import RealESRGANer
            net = RRDBNet(num_in_ch=3, num_out_ch=3, num_feat=64, num_block=23, num_grow_ch=32, scale=2)
            self.upsampler = RealESRGANer(scale=2, model_path=os.path.join(self.models_dir, "RealESRGAN_x2plus.pth"), model=net,
                                          tile=0, tile_pad=10, pre_pad=0, half=True, device=self.device)
        return self.upsampler

    def _matting(self):
        if self.matting is None:
            import torch
            from torchvision import transforms
            from transformers import AutoModelForImageSegmentation
            if not self.birefnet_dir:
                raise RuntimeError("background replacement needs BiRefNet (MOONPIE_AVATAR_BIREFNET)")
            model = AutoModelForImageSegmentation.from_pretrained(self.birefnet_dir, trust_remote_code=True, local_files_only=True)
            model = model.eval().to(self.device).half()
            prep = transforms.Compose([transforms.ToTensor(), transforms.Resize((1024, 1024), antialias=True),
                                       transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])])
            self.matting = (model, prep, torch)
        return self.matting

    def unload(self) -> None:
        self.gfpgan = self.upsampler = self.matting = None
        gc.collect()
        try:
            import torch
            torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass

    # ---------------------------------------------------------------------------------------------- steps
    def restore_face(self, frame: np.ndarray, strength: float) -> np.ndarray:
        import cv2
        gfp = self._gfpgan()
        _, _, restored = gfp.enhance(frame, has_aligned=False, only_center_face=True, paste_back=True, weight=0.5)
        if restored is None:
            return frame
        if restored.shape != frame.shape:
            restored = cv2.resize(restored, (frame.shape[1], frame.shape[0]), interpolation=cv2.INTER_LANCZOS4)
        return cv2.addWeighted(restored, strength, frame, 1.0 - strength, 0) if strength < 1 else restored

    def upscale(self, frame: np.ndarray) -> np.ndarray:
        out, _ = self._upsampler().enhance(frame, outscale=2)
        return out

    def mask(self, frame: np.ndarray) -> np.ndarray:
        import cv2
        model, prep, torch = self._matting()
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        with torch.inference_mode():
            x = prep(rgb).unsqueeze(0).to(self.device).half()
            pred = model(x)[-1].sigmoid().float()[0, 0].cpu().numpy()
        return cv2.resize(pred, (frame.shape[1], frame.shape[0]), interpolation=cv2.INTER_LINEAR)

    # ---------------------------------------------------------------------------------------------- whole video
    def process(self, src: str, audio: str, dst: str, *, size: tuple[int, int], crop: tuple[int, int, int, int] | None = None,
                background: str = "keep", background_image: str | None = None, background_color: str = "#00B140",
                face_restore: bool = False, face_strength: float = 0.6, upscale: str = "auto", fps: int = 25,
                progress: Callable[[float, str], None] | None = None, cancelled: Callable[[], bool] | None = None) -> dict[str, Any]:
        """`src` (25 fps) -> `dst` at `size`, with the asked post-processing, muxed with `audio`."""
        import cv2
        cap = cv2.VideoCapture(src)
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        out_w, out_h = size
        silent = str(Path(dst).with_suffix(".silent.mp4"))
        writer = M.FrameWriter(silent, out_w, out_h, 25, crf=14)
        bg_frame = None
        if background == "replace" and background_image:
            img = cv2.imread(background_image, cv2.IMREAD_COLOR)
            if img is None:
                raise ValueError("the background picture could not be read")
            scale = max(out_w / img.shape[1], out_h / img.shape[0])
            img = cv2.resize(img, (int(img.shape[1] * scale + 1), int(img.shape[0] * scale + 1)), interpolation=cv2.INTER_AREA)
            y, x = (img.shape[0] - out_h) // 2, (img.shape[1] - out_w) // 2
            bg_frame = img[y:y + out_h, x:x + out_w]
        elif background in ("replace", "green"):
            hexa = background_color if background == "replace" else "#00B140"
            hexa = hexa.lstrip("#")
            r, g, b = int(hexa[0:2], 16), int(hexa[2:4], 16), int(hexa[4:6], 16)
            bg_frame = np.zeros((out_h, out_w, 3), dtype=np.uint8)
            bg_frame[:] = (b, g, r)
        prev_mask = None
        upscaled = 0
        n = 0
        try:
            while True:
                ok, frame = cap.read()
                if not ok:
                    break
                if cancelled and cancelled():
                    raise M.MediaError("cancelled")
                if crop is not None:
                    x, y, w, h = crop
                    frame = frame[y:y + h, x:x + w]
                if face_restore:
                    frame = self.restore_face(frame, face_strength)
                # Real-ESRGAN only for a real enlargement (over 1.5x); a smaller step is Lanczos, 0.3 s/frame cheaper.
                if frame.shape[1] * 1.5 < out_w and upscale in ("auto", "2x"):
                    frame = self.upscale(frame)
                    upscaled += 1
                if (frame.shape[1], frame.shape[0]) != (out_w, out_h):
                    interp = cv2.INTER_AREA if frame.shape[1] > out_w else cv2.INTER_LANCZOS4
                    frame = cv2.resize(frame, (out_w, out_h), interpolation=interp)
                if background != "keep":
                    m = self.mask(frame)
                    m = m if prev_mask is None else 0.6 * m + 0.4 * prev_mask
                    prev_mask = m
                    alpha = m[..., None]
                    if background == "blur":
                        back = cv2.GaussianBlur(frame, (0, 0), sigmaX=max(out_w, out_h) / 60)
                    else:
                        back = bg_frame
                    frame = (frame.astype(np.float32) * alpha + back.astype(np.float32) * (1 - alpha)).astype(np.uint8)
                writer.write(np.ascontiguousarray(frame))
                n += 1
                if progress and total and n % 10 == 0:
                    progress(n / total, f"finishing frame {n} of {total}")
            writer.close()
        except BaseException:
            writer.abort()
            raise
        finally:
            cap.release()
        M.mux(silent, audio, dst, crf=16, fps=fps if fps != 25 else None, cancelled=cancelled)
        Path(silent).unlink(missing_ok=True)
        return {"frames": n, "width": out_w, "height": out_h, "fps": fps, "upscaled_frames": upscaled,
                "face_restored": bool(face_restore), "background": background}
