#!/usr/bin/env python3
"""Moon-Pie worker `music-levo`: Tencent LeVo 2 (SongGeneration-v2-large) text + lyrics to song, 48 kHz stereo.

LICENCE: Tencent "License Terms of SongGeneration" - academic, research and education use only, never commercial or
production use. Every output carries `commercial_use: false` in its metadata and a licence comment in the WAV.

Upstream code (not on PyPI; Tencent removed github.com/tencent-ailab/SongGeneration): a checkout of the research code
at ${MOONPIE_RUNTIME}/src/SongGeneration (LEVO_SRC). Weights: lglg666/SongGeneration-Runtime (ckpt/, third_party/)
in LEVO_HOME and lglg666/SongGeneration-v2-large in LEVO_HOME/ckpt/songgeneration_v2_large. See README.md.

Pipeline (generate.py / tools/gradio/levo_inference.py of the upstream code):
  planning   lyrics -> LeVo structure string, style fields -> LeVo description, token-length checks, seed
  composing  the LeLM language model samples mixed + vocal + accompaniment tokens (25 per second) until EOS or the cap
  rendering  the diffusion decoder + VAE turn the tokens into 48 kHz stereo (mix, and optionally vocals / instrumental)

    MOONPIE_WORKER_TOKEN=... python workers/music-levo/worker.py --port 9461 [--load]
    python workers/music-levo/worker.py --self-check
"""
from __future__ import annotations

import ast
import gc
import math
import operator
import os
import random
import re
import shutil
import sys
import tempfile
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from moonpie_worker import Check, JobError, SpecError, Worker, main  # noqa: E402
from moonpie_worker.errors import OutOfMemory  # noqa: E402
from moonpie_worker import sysutil  # noqa: E402

ENGINE = {"id": "levo", "label": "LeVo 2 (SongGeneration v2 large)", "license": "Tencent SongGeneration licence (non-commercial)",
          "max_seconds": 270, "sample_rate": 48000, "channels": 2}
MODEL_ID = "lglg666/SongGeneration-v2-large"
LICENSE_COMMENT = "LeVo 2 — non-commercial use only (Tencent SongGeneration licence: academic, research and education use)"
FRAME_RATE = 25                 # LM tokens per second of audio
CODEBOOK_DELAY = 250            # codebooks_pattern.delay.delays = [0, 250, 250]: extra LM steps after the last frame
LYRIC_MAX_TOKENS = 600          # conditioners.description.QwTokenizer.max_len (the lyric conditioner)
DESCRIPTION_MAX_TOKENS = 100    # conditioners.type_info.QwTextTokenizer.max_len (the style description)
PROMPT_SECONDS = 10             # prompt audio: the first 10 s are used (upstream)
MAX_REFERENCE_BYTES = 64 * 1024 * 1024
FADE_SECONDS = 2.0              # fade-out when the song was cut at the length cap
PROGRESS_INTERVAL_S = 1.0       # composing progress events at most this often

# Upstream generation defaults for v2 on a 32 GB card (generate.py takes generate_lowmem() below 32 GiB free, and the
# gradio app shows the same values): cfg 1.5, temperature 0.9, top_k 50, top_p 0, repetition window 50, 10 diffusion
# steps (Flow1dVAESeparate.decode), diffusion guidance 1.5.
DEFAULT_CFG, DEFAULT_TEMPERATURE, DEFAULT_TOP_K = 1.5, 0.9, 50
DIFFUSION_STEPS = {"high": 10, "fast": 5}
SILENT_VOCAL_TOKEN, SILENT_BGM_TOKEN = 3142, 9670  # CodecLM.generate_audio: the "no vocals" / "no accompaniment" codes

VOCAL_TAGS = ("[verse]", "[chorus]", "[bridge]")
INSTRUMENTAL_TAGS = ("[intro-short]", "[intro-medium]", "[intro-long]", "[outro-short]", "[outro-medium]", "[outro-long]",
                     "[inst-short]", "[inst-medium]", "[inst-long]", "[silence]")


# ====================================================================================================================
# planning: pure functions (unit-tested without the model)
# ====================================================================================================================

def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def lerp3(x: float, at0: float, at_half: float, at1: float) -> float:
    """Piecewise-linear map of x in 0..1 with the value at 0.5 fixed (the upstream default)."""
    x = clamp(float(x), 0.0, 1.0)
    return at0 + (at_half - at0) * x * 2 if x <= 0.5 else at_half + (at1 - at_half) * (x - 0.5) * 2


def cfg_for(style_strength: float) -> float:
    """style_strength 0..1 -> LM classifier-free-guidance coefficient: 0 -> 1.0 (no guidance), 0.5 -> 1.5 (upstream), 1 -> 2.5."""
    return round(lerp3(style_strength, 1.0, DEFAULT_CFG, 2.5), 4)


def sampling_for(weirdness: float) -> tuple[float, int]:
    """weirdness 0..1 -> (temperature, top_k): 0 -> (0.6, 17), 0.5 -> (0.9, 50) (upstream), 1 -> (1.2, 150)."""
    w = clamp(float(weirdness), 0.0, 1.0)
    return round(lerp3(w, 0.6, DEFAULT_TEMPERATURE, 1.2), 4), int(round(DEFAULT_TOP_K * 3 ** (2 * w - 1)))


_SECTION_ALIASES = [
    # (regex on the lower-cased tag text, LeVo tag or a callable(size) -> tag)
    (r"^(pre[- ]?chorus|verse|rap|spoken( word)?|pre[- ]?hook)\b", "[verse]"),
    (r"^(chorus|hook|refrain|post[- ]?chorus|drop)\b", "[chorus]"),
    (r"^(bridge|middle[- ]?8|breakdown)\b", "[bridge]"),
    (r"^intro\b", "intro"),
    (r"^(outro|end|ending|fade[- ]?out|coda)\b", "outro"),
    (r"^(inst|instrumental|interlude|solo|guitar solo|piano solo|sax solo|break|instrumental break)\b", "inst"),
    (r"^silence\b", "[silence]"),
]
_SIZES = ("short", "medium", "long")
_CJK = re.compile(r"[぀-ヿ㐀-䶿一-鿿豈-﫿]")
_LATIN = re.compile(r"[A-Za-zÀ-ɏ]")


def map_section_tag(raw: str) -> str | None:
    """'[Verse 2]' / 'Chorus' / 'intro-medium' / 'Instrumental (long)' -> the LeVo tag, None when unknown."""
    text = raw.strip().strip("[]").strip().lower()
    text = re.sub(r"[_]+", "-", text)
    if f"[{text}]" in VOCAL_TAGS or f"[{text}]" in INSTRUMENTAL_TAGS:
        return f"[{text}]"
    for pattern, tag in _SECTION_ALIASES:
        if re.search(pattern, text):
            if tag.startswith("["):
                return tag
            size = next((s for s in _SIZES if s in text), "short")  # bare [Intro]/[Outro]/[Inst] -> short (upstream app)
            return f"[{tag}-{size}]"
    return None


def is_cjk_text(text: str) -> bool:
    """Upstream check_language_by_text: >= 20 % CJK characters -> Chinese-style punctuation rules."""
    letters = [c for c in text if not c.isspace()]
    return bool(letters) and len(_CJK.findall(text)) / len(letters) >= 0.2


def clean_lyric_line(line: str) -> str:
    """One sung line -> LeVo form: half-width punctuation, sentence breaks as '.', no other punctuation."""
    line = unicodedata.normalize("NFKC", line)  # full-width -> half-width (，。！？ -> ,.!?)
    line = line.replace("’", "'").replace("‘", "'").replace("`", "'").replace("。", ".").replace("、", ",")
    line = re.sub(r"[!?;:…]+", ".", line)
    line = line.replace(",", " ")
    line = re.sub(r"[^\w\s'.\-]", " ", line)          # drop quotes, brackets, emoji, ... (keeps every script's letters)
    line = re.sub(r"(?<!\w)'|'(?!\w)", " ", line)     # apostrophes only inside words (can't, storm's)
    line = re.sub(r"\s*\.\s*", ". ", line)
    line = re.sub(r"(\.\s*){2,}", ". ", line)
    line = re.sub(r"\s+", " ", line).strip(" .-")
    return line


def _join_sentences(lines: list[str]) -> str:
    cjk = is_cjk_text(" ".join(lines))
    parts = [p.strip() for line in lines for p in line.split(".") if p.strip()]
    if cjk:  # README: Chinese - '.' between phrases, no space, no final period
        return ".".join(parts)
    return ". ".join(parts) + "."  # README: English (and other spaced scripts) - every sentence ends with '.'


def convert_lyrics(text: str) -> tuple[str, dict[str, Any]]:
    """User lyrics with [Verse]/[Chorus]/... tags (Suno style, one line per phrase) -> the LeVo `gt_lyric` string.

    Also accepts lyrics already written in LeVo form ("[verse] a. b ; [chorus] ..."). Returns (lyric, info) where
    info has `sections` (the LeVo tags in order), `notes` (what was changed) and `cjk`. Raises SpecError(field=lyrics).
    """
    notes: list[str] = []
    text = unicodedata.normalize("NFKC", text or "").replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip():
        raise SpecError("lyrics are empty: write lyrics with [Verse]/[Chorus] sections, or set instrumental", field="lyrics")
    # Split at tags. A ';' outside a tag ends a section (LeVo form); a blank line keeps the current section.
    pieces = re.split(r"(\[[^\[\]\n]{1,40}\])", text)
    sections: list[tuple[str, list[str]]] = []
    current: tuple[str, list[str]] | None = None
    unknown: list[str] = []
    for piece in pieces:
        if not piece:
            continue
        if piece.startswith("[") and piece.endswith("]"):
            tag = map_section_tag(piece)
            if tag is None:
                unknown.append(piece)
                continue
            current = (tag, [])
            sections.append(current)
            continue
        body_lines = [ln for chunk in piece.split(";") for ln in chunk.split("\n")]
        for ln in body_lines:
            if not ln.strip():
                continue
            if current is None:
                current = ("[verse]", [])
                sections.append(current)
                notes.append("text before the first section tag was sung as a [verse]")
            current[1].append(ln)
    if unknown:
        raise SpecError(f"unknown section tag(s) {', '.join(sorted(set(unknown)))[:200]}: use [Verse], [Chorus], [Bridge], "
                        "[Intro], [Outro], [Instrumental] (optionally -short/-medium/-long)", field="lyrics")
    out: list[str] = []
    tags: list[str] = []
    for tag, lines in sections:
        cleaned = [c for c in (clean_lyric_line(ln) for ln in lines) if c]
        if tag in VOCAL_TAGS:
            if not cleaned:
                notes.append(f"an empty {tag} section was dropped")
                continue
            out.append(f"{tag} {_join_sentences(cleaned)}")
        else:
            if cleaned:
                notes.append(f"words inside the instrumental section {tag} were dropped (instrumental sections take no lyrics)")
            out.append(tag)
        tags.append(tag)
    if not any(t in VOCAL_TAGS for t in tags):
        raise SpecError("lyrics need at least one [Verse], [Chorus] or [Bridge] with words (or set instrumental)", field="lyrics")
    return " ; ".join(out), {"sections": tags, "notes": notes, "cjk": is_cjk_text(" ".join(out))}


def build_description(prompt: str, vocal: str, bpm: int | None, instrumental: bool) -> str | None:
    """Our style fields -> LeVo's comma-separated tag description ("female, pop, happy, piano, the bpm is 120.").

    The upstream rule is tags, not sentences; the user's text is kept as written (lower-cased, as upstream does), with
    line breaks / semicolons turned into commas. None when there is nothing to say (upstream then sends '.').
    """
    text = unicodedata.normalize("NFKC", prompt or "").strip().lower()
    text = re.sub(r"[\n;|]+", ", ", text)
    text = re.sub(r"\s+", " ", text)
    tags = [t.strip(" .") for t in text.split(",")]
    tags = [t for t in tags if t]
    words = set(re.findall(r"[a-z]+", " ".join(tags)))
    if vocal in ("female", "male") and not instrumental and not ({"female", "male", "woman", "man"} & words):
        tags.insert(0, vocal)
    if bpm is not None and "bpm" not in words:
        tags.append(f"the bpm is {int(bpm)}")
    return (", ".join(tags) + ".") if tags else None


def levo_description(description: str | None, instrumental: bool) -> str:
    """generate.py (v2): the musicality tag first; pure music adds [Pure-Music]."""
    if instrumental:
        return "[Musicality-very-high], [Pure-Music], " + description if description else "."
    return "[Musicality-very-high], " + (description or ".")


def plan_job(spec: dict[str, Any]) -> dict[str, Any]:
    """Everything decided before the model runs: the LeVo inputs, the sampling values and what is ignored."""
    ignored: list[str] = []
    notes: list[str] = []
    instrumental = bool(spec["instrumental"])
    use_reference = spec.get("reference_audio") is not None
    if spec.get("negative_prompt", "").strip():
        ignored.append("negative_prompt")
    if spec.get("key"):
        ignored.append("key")
    if spec.get("time_signature"):
        ignored.append("time_signature")
    if instrumental:
        lyric, sections = ".", []
        if spec.get("lyrics", "").strip():
            ignored.append("lyrics")
        if spec["vocal"] != "auto":
            ignored.append("vocal")
        if spec["stems"]:
            ignored.append("stems")
    else:
        lyric, info = convert_lyrics(spec.get("lyrics", ""))
        sections = info["sections"]
        notes += info["notes"]
    description = build_description(spec.get("prompt", ""), spec["vocal"], spec.get("bpm"), instrumental)
    if use_reference and description:
        # README: "Avoid providing both prompt_audio_path and descriptions"; the upstream app drops the text then.
        for name in ("prompt", "bpm") + (() if instrumental else ("vocal",)):
            if (name == "prompt" and spec.get("prompt", "").strip()) or (name == "bpm" and spec.get("bpm") is not None) \
                    or (name == "vocal" and spec["vocal"] != "auto"):
                if name not in ignored:
                    ignored.append(name)
        notes.append("a reference audio replaces the text style description (upstream advice)")
        description = None
    temperature, top_k = sampling_for(spec["weirdness"])
    seconds = spec.get("seconds")
    cap = float(seconds) if seconds is not None else float(ENGINE["max_seconds"])
    return {
        "lyric": lyric, "sections": sections, "instrumental": instrumental,
        "description": description, "levo_description": levo_description(description, instrumental),
        "cfg": cfg_for(spec["style_strength"]), "temperature": temperature, "top_k": top_k,
        "diffusion_steps": DIFFUSION_STEPS[spec["quality"]], "cap_seconds": cap,
        "gen_type": "bgm" if instrumental else "mixed", "stems": bool(spec["stems"]) and not instrumental,
        "use_reference": use_reference, "ignored": ignored, "notes": notes,
    }


# ====================================================================================================================
# audio post-processing (pure, numpy)
# ====================================================================================================================

def to_frames(wave) -> Any:
    """Model output [C, T] / [1, C, T] tensor or array -> float32 numpy (T, C)."""
    import numpy as np
    data = wave.detach().float().cpu().numpy() if hasattr(wave, "detach") else np.asarray(wave, dtype=np.float32)
    while data.ndim > 2:
        data = data[0]
    if data.ndim == 1:
        data = data[:, None]
    elif data.shape[0] <= 8 and data.shape[0] < data.shape[-1]:
        data = data.T
    return np.ascontiguousarray(data, dtype=np.float32)


def fade_out(samples, rate: int, seconds: float = FADE_SECONDS):
    import numpy as np
    n = min(len(samples), int(rate * seconds))
    if n > 1:
        samples = samples.copy()
        samples[-n:] *= np.linspace(1.0, 0.0, n, dtype=np.float32)[:, None]
    return samples


def peak_gain(tracks: list, target_db: float = -1.0) -> float:
    """One gain for all tracks so the loudest peak sits at target_db (keeps the stems' balance with the mix)."""
    import numpy as np
    peak = max((float(np.abs(t).max()) if t.size else 0.0) for t in tracks) if tracks else 0.0
    return 10 ** (target_db / 20) / peak if peak > 1e-6 else 1.0


def audio_stats(samples) -> dict[str, float]:
    import numpy as np
    if not samples.size:
        return {"peak_db": -120.0, "rms_db": -120.0, "clipped_fraction": 0.0}
    peak = float(np.abs(samples).max())
    rms = float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))
    return {"peak_db": round(20 * math.log10(max(peak, 1e-6)), 2), "rms_db": round(20 * math.log10(max(rms, 1e-6)), 2),
            "clipped_fraction": round(float(np.mean(np.abs(samples) >= 0.999)), 6)}


def write_wav(path: Path, samples, rate: int, comment: str = LICENSE_COMMENT) -> None:
    """24-bit PCM WAV with a LIST/INFO comment (ICMT) and copyright (ICOP), written to a temp name then renamed."""
    import numpy as np
    import soundfile as sf
    tmp = path.with_name(f".{path.stem}.{uuid.uuid4().hex}.part")
    try:
        with sf.SoundFile(str(tmp), "w", samplerate=int(rate), channels=int(samples.shape[1]), subtype="PCM_24",
                          format="WAV") as f:
            try:
                f.comment = comment
                f.copyright = "Generated with Tencent LeVo 2 (SongGeneration); non-commercial use only"
                f.software = "Moon-Pie music-levo"
            except Exception:  # noqa: BLE001 - metadata is best effort
                pass
            f.write(np.clip(samples, -1.0, 1.0))
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


# ====================================================================================================================
# the engine (everything that touches the upstream code and the GPU); tests replace it with a fake
# ====================================================================================================================

class _SafeArith(ast.NodeVisitor):
    """Replacement for the upstream OmegaConf resolver `eval` (lambda x: eval(x)): integer/float arithmetic only."""
    OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
           ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow, ast.USub: operator.neg,
           ast.UAdd: operator.pos}

    @classmethod
    def evaluate(cls, text: Any) -> Any:
        return cls().visit(ast.parse(str(text), mode="eval").body)

    def visit_Constant(self, node):  # noqa: N802
        if isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
            return node.value
        raise ValueError("only numbers are allowed")

    def visit_BinOp(self, node):  # noqa: N802
        return self.OPS[type(node.op)](self.visit(node.left), self.visit(node.right))

    def visit_UnaryOp(self, node):  # noqa: N802
        return self.OPS[type(node.op)](self.visit(node.operand))

    def generic_visit(self, node):
        raise ValueError(f"unsupported expression: {type(node).__name__}")


def safe_eval(text: Any) -> Any:
    return _SafeArith.evaluate(text)


class LevoEngine:
    """Loads and runs the upstream modules. One job at a time (the worker holds `lock`)."""

    def __init__(self, src: Path, home: Path, ckpt: Path, log: Callable[[str], None] = print):
        self.src, self.home, self.ckpt = src, home, ckpt
        self.log = log
        self.cfg: Any = None
        self.lm: Any = None
        self.sep: Any = None            # Flow1dVAESeparate: diffusion decoder + VAE (+ the dual-track encoder)
        self.prompt_tok: Any = None     # Flow1dVAE1rvq, only for reference audio (lazy)
        self.demucs: Any = None         # htdemucs separator, only for reference audio (lazy)
        self.on_gpu = False
        self.lm_load_report: dict[str, int] = {}

    # ---------------------------------------------------------------- setup
    def _paths(self) -> None:
        # Same order as the upstream generate.sh PYTHONPATH (+ the runtime dir, which holds the `third_party` package).
        for p in (self.src / "codeclm" / "tokenizer", self.src / "codeclm" / "tokenizer" / "Flow1dVAE", self.src,
                  self.home):
            if str(p) not in sys.path:
                sys.path.insert(0, str(p))
        # Final order must be: tokenizer, src, Flow1dVAE, home ... -> rebuild explicitly.
        want = [str(self.src / "codeclm" / "tokenizer"), str(self.src), str(self.src / "codeclm" / "tokenizer" / "Flow1dVAE"),
                str(self.home)]
        sys.path[:] = want + [p for p in sys.path if p not in want]
        os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    def _config(self):
        from omegaconf import OmegaConf
        src = self.src
        for name, fn in (("eval", safe_eval), ("concat", lambda *x: [b for a in x for b in a]),
                         ("get_fname", lambda: "default"),
                         ("load_yaml", lambda x: list(OmegaConf.load(str(x if os.path.isabs(str(x)) else src / str(x)))))):
            if not OmegaConf.has_resolver(name):
                OmegaConf.register_new_resolver(name, fn)
        cfg = OmegaConf.load(str(self.ckpt / "config.yaml"))
        cfg.mode = "inference"
        cfg.lm.use_flash_attn_2 = False  # V100: no flash-attention 2 (optional upstream)
        home = self.home

        def absolute(value: str) -> str:
            return str((home / value).resolve()) if not os.path.isabs(value) else value
        for key in ("audio_tokenizer_checkpoint", "audio_tokenizer_checkpoint_sep"):
            kind, rel = str(cfg[key]).split("_", 1)
            cfg[key] = f"{kind}_{absolute(rel)}"
        cfg.vae_config = absolute(str(cfg.vae_config))
        cfg.vae_model = absolute(str(cfg.vae_model))
        cfg.conditioners.description.QwTokenizer.token_path = absolute(str(cfg.conditioners.description.QwTokenizer.token_path))
        cfg.conditioners.type_info.QwTextTokenizer.token_path = absolute(str(cfg.conditioners.type_info.QwTextTokenizer.token_path))
        return cfg

    def load(self, report: Callable[[str, float], None]) -> dict[str, Any]:
        import torch
        self._paths()
        torch.backends.cudnn.enabled = False  # upstream generate.py / gradio app
        self.cfg = cfg = self._config()
        from codeclm.models import builders
        report("building the language model", 0.05)
        t0 = time.monotonic()
        lm = builders.get_lm_model(cfg, version="v2")
        report("reading model.pt (12.9 GB)", 0.15)
        state = torch.load(str(self.ckpt / "model.pt"), map_location="cpu", mmap=True, weights_only=True)
        lm_state = {k[len("audiolm."):]: v for k, v in state.items() if k.startswith("audiolm.")}
        missing, unexpected = lm.load_state_dict(lm_state, strict=False)
        self.lm_load_report = {"tensors": len(lm_state), "missing": len(missing), "unexpected": len(unexpected)}
        if missing:
            self.log(f"LeVo LM: {len(missing)} missing keys, e.g. {list(missing)[:5]}")
        del state, lm_state
        lm = lm.eval().half()          # fp16 on the host first: the GPU never holds the fp32 copy
        report("moving the language model to the GPU", 0.45)
        lm = lm.cuda()
        lm.cfg = cfg
        self.lm = lm
        gc.collect()
        t_lm = time.monotonic() - t0
        report("loading the diffusion decoder and VAE", 0.6)
        t1 = time.monotonic()
        self.sep = builders.get_audio_tokenizer_model(cfg.audio_tokenizer_checkpoint_sep, cfg).eval().cuda()
        self.on_gpu = True
        torch.cuda.empty_cache()
        report("ready", 1.0)
        return {"lm_seconds": round(t_lm, 1), "decoder_seconds": round(time.monotonic() - t1, 1), "lm_state": self.lm_load_report}

    def park(self) -> None:
        import torch
        for m in (self.lm, self.sep, self.prompt_tok, self.demucs):
            if m is not None:
                m.to("cpu")
        if self.sep is not None:
            self.sep.model.device = "cpu"
        self.on_gpu = False
        gc.collect()
        torch.cuda.empty_cache()

    def unpark(self) -> None:
        import torch
        self.lm.cuda()
        self.sep.to(torch.device("cuda"))
        self.sep.model.device = torch.device("cuda")
        self.on_gpu = True

    def release(self) -> None:
        self.lm = self.sep = self.prompt_tok = self.demucs = None
        self.on_gpu = False

    # ---------------------------------------------------------------- helpers
    def token_counts(self, lyric: str, description: str) -> tuple[int, int]:
        conds = self.lm.condition_provider.conditioners
        lyric_n = len(conds["description"].tokenize([lyric])["input_ids"][0])
        desc_n = len(conds["type_info"].tokenize([description])["input_ids"][0])
        return lyric_n, desc_n

    def _prompt_models(self, report: Callable[[str], None]):
        import torch
        from codeclm.models import builders
        if self.prompt_tok is None:
            report("loading the reference-audio tokenizer")
            self.prompt_tok = builders.get_audio_tokenizer_model(self.cfg.audio_tokenizer_checkpoint, self.cfg).eval()
        if self.demucs is None:
            report("loading the vocal separator")
            from third_party.demucs.models.pretrained import get_model_from_yaml
            self.demucs = get_model_from_yaml(str(self.home / "third_party/demucs/ckpt/htdemucs.yaml"),
                                              str(self.home / "third_party/demucs/ckpt/htdemucs.pth")).eval()
        self.prompt_tok.cuda()
        self.demucs.to(torch.device("cuda"))

    def prepare_reference(self, path: Path, workdir: Path, report: Callable[[str], None]) -> dict[str, Any]:
        """generate.py Separator.run + encode: first 10 s at 48 kHz stereo -> full / vocal / bgm waves and tokens."""
        import numpy as np
        import soundfile as sf
        import torch
        import torchaudio
        try:
            data, rate = sf.read(str(path), dtype="float32", always_2d=True)
        except Exception:  # noqa: BLE001 - m4a and friends through a guarded ffmpeg (never librosa/audioread's probe)
            from moonpie_worker.media import decode_audio_file
            try:
                data, rate = decode_audio_file(path)
            except (ValueError, OSError) as exc:
                raise SpecError("reference_audio is not a readable audio file", field="reference_audio") from exc
        if data.size == 0:
            raise SpecError("reference_audio has no samples", field="reference_audio")
        wav = torch.from_numpy(np.ascontiguousarray(data.T))
        if rate != 48000:
            wav = torchaudio.functional.resample(wav, int(rate), 48000)
        wav = wav[:, : 48000 * PROMPT_SECONDS]
        if wav.shape[0] == 1:
            wav = wav.repeat(2, 1)
        elif wav.shape[0] > 2:
            wav = wav[:2]
        if wav.shape[-1] < 48000:
            raise SpecError("reference_audio must be at least 1 second long", field="reference_audio")
        self._prompt_models(report)
        report("separating vocals from the reference")
        # BagOfModels.separate() in memory: its file I/O needs ffmpeg or torchaudio.load/save (gone in torchaudio 2.9).
        from third_party.demucs.models.apply import apply_model
        dm = self.demucs
        x = torchaudio.functional.resample(wav, 48000, int(dm.samplerate))
        ref = x.mean(0)
        mean, std = ref.mean(), ref.std().clamp_min(1e-8)
        with torch.no_grad():
            sources = apply_model(dm, ((x - mean) / std)[None], device=torch.device("cuda"), shifts=1, split=True,
                                  overlap=0.25, progress=False, num_workers=0, segment=None)[0]
        sources = sources * std + mean
        vocal = sources[list(dm.sources).index("vocal")].float().cpu()  # generate.py: vocals; bgm = full - vocals
        vocal = torchaudio.functional.resample(vocal, int(dm.samplerate), 48000)
        n = min(vocal.shape[-1], wav.shape[-1])
        full, vocal = wav[:, :n], vocal[:, :n]
        bgm = full - vocal
        report("encoding the reference")
        with torch.no_grad():
            pmt_tokens, _ = self.prompt_tok.encode(full[None].cuda())
            vocal_tokens, bgm_tokens = self.sep.encode(vocal[None].cuda(), bgm[None].cuda())
        self.prompt_tok.cpu()
        self.demucs.cpu()
        torch.cuda.empty_cache()
        return {"full": full[None], "vocal": vocal[None], "bgm": bgm[None], "pmt_tokens": pmt_tokens,
                "vocal_tokens": vocal_tokens, "bgm_tokens": bgm_tokens}

    # ---------------------------------------------------------------- the two model stages
    def compose(self, plan: dict[str, Any], reference: dict[str, Any] | None, step: Callable[[int, int], None]):
        """LM sampling. step(done, total) is called before every LM step (raise there to cancel). Returns tokens [1, 3, T]."""
        import torch
        from codeclm.models import CodecLM
        model = CodecLM(name="moonpie", lm=self.lm, audiotokenizer=None, max_duration=self.cfg.max_dur,
                        seperate_tokenizer=self.sep)
        model.set_generation_params(duration=plan["cap_seconds"], extend_stride=5, temperature=plan["temperature"],
                                    cfg_coef=plan["cfg"], top_k=plan["top_k"], top_p=0.0, record_tokens=True,
                                    record_window=50)
        total = int(plan["cap_seconds"] * FRAME_RATE) + CODEBOOK_DELAY
        lm = self.lm
        original = lm._sample_next_token
        counter = {"n": 0}

        def hooked(*args, **kwargs):
            step(counter["n"], total)
            counter["n"] += 1
            return original(*args, **kwargs)
        inputs = {
            "lyrics": [plan["lyric"].replace("  ", " ")] if plan["gen_type"] != "bgm" else ".",
            "descriptions": [plan["levo_description"]],
            "melody_wavs": reference["pmt_tokens"] if reference else None,
            "vocal_wavs": reference["vocal_tokens"] if reference else None,
            "bgm_wavs": reference["bgm_tokens"] if reference else None,
            "melody_is_wav": False if reference else True,
        }
        lm._sample_next_token = hooked
        try:
            with torch.autocast(device_type="cuda", dtype=torch.float16), torch.no_grad():
                tokens = model.generate(**inputs, return_tokens=True)
        finally:
            del lm._sample_next_token
        return tokens, counter["n"]

    def render(self, tokens, gen_type: str, steps: int, reference: dict[str, Any] | None, segment: Callable[[int], None]):
        """Diffusion + VAE for one track: CodecLM.generate_audio with a chosen number of diffusion steps. -> [2, T]."""
        import torch
        tango = self.sep.model
        vocal_tok, bgm_tok = tokens[:, [1], :], tokens[:, [2], :]
        prompt_vocal = reference["vocal"] if reference else None
        prompt_bgm = reference["bgm"] if reference else None
        if gen_type == "bgm":
            vocal_tok = torch.full_like(vocal_tok, SILENT_VOCAL_TOKEN)
            prompt_vocal = torch.zeros_like(prompt_vocal) if prompt_vocal is not None else None
        elif gen_type == "vocal":
            bgm_tok = torch.full_like(bgm_tok, SILENT_BGM_TOKEN)
            prompt_bgm = torch.zeros_like(prompt_bgm) if prompt_bgm is not None else None
        original = tango.model.inference_codes
        counter = {"n": 0}

        def hooked(*args, **kwargs):
            segment(counter["n"])
            counter["n"] += 1
            return original(*args, **kwargs)
        tango.model.inference_codes = hooked
        try:
            with torch.no_grad():
                wav = tango.code2sound([vocal_tok, bgm_tok], prompt_vocal=prompt_vocal, prompt_bgm=prompt_bgm,
                                       guidance_scale=1.5, num_steps=steps, disable_progress=True, chunked=True,
                                       chunk_size=128)
        finally:
            del tango.model.inference_codes
        return wav

    @staticmethod
    def segments_for(frames: int, reference: bool) -> int:
        """How many 40 s diffusion windows code2sound runs for `frames` LM frames (hop 30 s)."""
        n = frames + (PROMPT_SECONDS * FRAME_RATE + 1 if reference else 0)
        n = max(n, 1000)
        return max(1, math.ceil((n - 250) / 750))


# ====================================================================================================================
# the worker
# ====================================================================================================================

def _env_path(name: str, default: Path) -> Path:
    value = os.environ.get(name)
    return Path(os.path.expandvars(os.path.expanduser(value))) if value else default


class LevoWorker(Worker):
    supports_park = True

    def __init__(self, manifest_path: Path | None = None):
        super().__init__(manifest_path)
        music = os.environ.get("MOONPIE_MUSIC_MODELS") or self._root("MOONPIE_MUSIC_MODELS")
        runtime = os.environ.get("MOONPIE_RUNTIME") or self._root("MOONPIE_RUNTIME")
        self.home = _env_path("LEVO_HOME", Path(music or ".") / "levo2")
        self.src = _env_path("LEVO_SRC", Path(runtime or ".") / "src" / "SongGeneration")
        self.ckpt = _env_path("LEVO_CKPT", self.home / "ckpt" / "songgeneration_v2_large")
        self.engine: Any = None
        self.parked = False
        self.lock = threading.Lock()
        self.load_info: dict[str, Any] = {}

    @staticmethod
    def _root(name: str) -> str | None:
        try:
            from moonpie_worker import paths as _paths
            value = _paths.read_overlay().get(name)
            return value or None
        except Exception:  # noqa: BLE001
            return None

    def make_engine(self) -> Any:
        return LevoEngine(self.src, self.home, self.ckpt, log=lambda m: print(m, file=sys.stderr, flush=True))

    # ------------------------------------------------------------------ lifecycle
    def load(self, options, report):
        if self.engine is not None and self.parked:
            report("moving the model back to the GPU", 0.3)
            with self.lock:
                self.engine.unpark()
            self.parked = False
            report("ready", 1.0)
            return {**self.load_info, "unparked": True}
        if self.engine is None:
            for path in (self.ckpt / "model.pt", self.ckpt / "config.yaml", self.src / "codeclm",
                         self.home / "ckpt" / "model_septoken" / "model_2.safetensors"):
                if not path.exists():
                    raise JobError(f"LeVo is still being installed: {path} is missing", code="failed")
            engine = self.make_engine()
            t0 = time.monotonic()
            try:
                info = engine.load(report)
            except Exception:
                engine.release()
                gc.collect()
                sysutil.release_cuda()
                raise
            self.engine = engine
            self.parked = False
            self.load_info = {**(info or {}), "load_seconds": round(time.monotonic() - t0, 1)}
        report("ready", 1.0)
        return dict(self.load_info)

    def park(self) -> None:
        if self.engine is not None:
            with self.lock:
                self.engine.park()
            self.parked = True

    def unload(self) -> None:
        with self.lock:
            if self.engine is not None:
                self.engine.release()
            self.engine = None
            self.parked = False
        gc.collect()
        sysutil.release_cuda()

    def health(self):
        return {"engine": ENGINE["id"], "label": ENGINE["label"], "license": ENGINE["license"], "commercial_use": False,
                "sample_rate": ENGINE["sample_rate"], "channels": ENGINE["channels"], "max_seconds": ENGINE["max_seconds"],
                "parked": self.parked, "src": str(self.src), "home": str(self.home), "ckpt": str(self.ckpt),
                "reference_models_loaded": bool(self.engine is not None and getattr(self.engine, "prompt_tok", None) is not None)}

    def self_check(self):
        checks = []
        for label, path in (("levo-src", self.src / "codeclm" / "models" / "lm_levo.py"),
                            ("levo-vocab", self.src / "conf" / "vocab.yaml"),
                            ("levo-runtime", self.home / "third_party" / "stable_audio_tools"),
                            ("levo-ckpt", self.ckpt / "model.pt")):
            checks.append(Check(label, path.exists(), str(path)))
        return checks

    # ------------------------------------------------------------------ validation
    def check(self, op, spec):
        for key in ("prompt", "lyrics", "negative_prompt"):
            spec[key] = (spec.get(key) or "").strip()
        for key in ("key", "time_signature"):
            if spec.get(key) is not None:
                spec[key] = spec[key].strip() or None
        plan_job(spec)  # raises SpecError(field=lyrics) for unusable lyrics before the job is accepted
        return spec

    # ------------------------------------------------------------------ jobs
    def run(self, job, ctx):
        import numpy as np
        spec = job.spec
        engine = self.engine
        if engine is None or self.parked:
            raise JobError("LeVo is not ready: not loaded", code="failed")
        t_job = time.monotonic()
        ctx.stage("planning", 0.0)
        plan = plan_job(spec)
        seed = spec["seed"] if spec.get("seed") is not None else random.SystemRandom().randrange(2 ** 31)
        lyric_tokens, desc_tokens = engine.token_counts(plan["lyric"], plan["levo_description"])
        if lyric_tokens > LYRIC_MAX_TOKENS:
            raise SpecError(f"lyrics are too long for LeVo: {lyric_tokens} tokens, the model reads at most "
                            f"{LYRIC_MAX_TOKENS} (roughly 2000 characters of English)", field="lyrics")
        if desc_tokens > DESCRIPTION_MAX_TOKENS:
            raise SpecError(f"style description is too long for LeVo: {desc_tokens} tokens, at most "
                            f"{DESCRIPTION_MAX_TOKENS}; use short comma-separated tags", field="prompt")
        ctx.log(f"lyric: {plan['lyric'][:600]}")
        ctx.log(f"description: {plan['levo_description']}")
        import torch
        torch.cuda.reset_peak_memory_stats()
        seed_everything(seed)
        tmp = Path(tempfile.mkdtemp(prefix="moonpie-levo-"))
        timings: dict[str, float] = {}
        try:
            with self.lock:
                ctx.check_cancelled()
                try:
                    reference = None
                    if plan["use_reference"]:
                        raw = ctx.read_blob(spec["reference_audio"], MAX_REFERENCE_BYTES, label="reference_audio")
                        ref_path = tmp / "reference.bin"
                        ref_path.write_bytes(raw)
                        t0 = time.monotonic()
                        reference = engine.prepare_reference(ref_path, tmp, lambda m: ctx.log(m))
                        timings["reference_s"] = round(time.monotonic() - t0, 2)
                        seed_everything(seed)
                    ctx.stage("composing", 0.03)
                    last = {"t": 0.0}

                    def on_step(done: int, total: int) -> None:
                        ctx.check_cancelled()
                        now = time.monotonic()
                        if now - last["t"] >= PROGRESS_INTERVAL_S:
                            last["t"] = now
                            ctx.progress(0.03 + 0.72 * done / max(total, 1), "composing", step=done, steps=total,
                                         seconds_composed=round(max(0, done - CODEBOOK_DELAY) / FRAME_RATE, 1))
                    t0 = time.monotonic()
                    tokens, lm_steps = engine.compose(plan, reference, on_step)
                    timings["compose_s"] = round(time.monotonic() - t0, 2)
                    frames = int(tokens.shape[-1])
                    cap_frames = int(plan["cap_seconds"] * FRAME_RATE)
                    truncated = frames >= cap_frames
                    ctx.check_cancelled()
                    tracks = [("audio.wav", plan["gen_type"])]
                    if plan["stems"]:
                        tracks += [("vocals.wav", "vocal"), ("instrumental.wav", "bgm")]
                    per = LevoEngine.segments_for(frames, reference is not None)
                    total_segments = per * len(tracks)
                    ctx.stage("rendering", 0.75)
                    rendered: list[tuple[str, Any]] = []
                    t0 = time.monotonic()
                    for index, (name, gen_type) in enumerate(tracks):
                        def on_segment(i: int, index=index, name=name) -> None:
                            ctx.check_cancelled()
                            done = index * per + i
                            ctx.progress(0.75 + 0.22 * done / max(total_segments, 1), f"rendering {name}",
                                         step=done, steps=total_segments)
                        wave = engine.render(tokens, gen_type, plan["diffusion_steps"], reference, on_segment)
                        rendered.append((name, to_frames(wave)))
                        ctx.check_cancelled()
                    timings["render_s"] = round(time.monotonic() - t0, 2)
                except JobError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    text = str(exc) or type(exc).__name__
                    if isinstance(exc, torch.cuda.OutOfMemoryError) or "out of memory" in text.lower():
                        torch.cuda.empty_cache()
                        raise OutOfMemory(text[:400]) from exc
                    raise
            peak_alloc = torch.cuda.max_memory_allocated() >> 20
            peak_reserved = torch.cuda.max_memory_reserved() >> 20
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            torch.cuda.empty_cache()
        rate = ENGINE["sample_rate"]
        out: list[tuple[str, Any]] = []
        for name, samples in rendered:
            if not np.isfinite(samples).all():
                raise JobError("The model produced invalid audio; try another seed", code="failed")
            if spec.get("seconds") is not None:
                samples = samples[: int(float(spec["seconds"]) * rate)]
            if truncated:
                samples = fade_out(samples, rate)
            out.append((name, samples))
        gain = peak_gain([s for _, s in out]) if spec["normalize"] else 1.0
        stats: dict[str, Any] = {}
        for name, samples in out:
            samples = samples * gain if gain != 1.0 else samples
            write_wav(ctx.path(name), samples, rate)
            kind = {"audio.wav": "audio", "vocals.wav": "vocals", "instrumental.wav": "instrumental"}[name]
            ctx.add_output(name, "audio", role=kind, duration=round(len(samples) / rate, 2))
            stats[name] = audio_stats(samples)
        duration = round(len(out[0][1]) / rate, 2)
        timings["total_s"] = round(time.monotonic() - t_job, 2)
        return {
            "engine": ENGINE["id"], "model": MODEL_ID, "quality": spec["quality"], "prompt": spec["prompt"],
            "lyrics": spec["lyrics"], "levo_lyrics": plan["lyric"], "levo_description": plan["levo_description"],
            "sections": plan["sections"], "instrumental": plan["instrumental"], "vocal": spec["vocal"], "seed": seed,
            "seconds": spec.get("seconds"), "duration": duration, "truncated": truncated, "bpm": spec.get("bpm"),
            "key": spec.get("key"), "time_signature": spec.get("time_signature"),
            "style_strength": spec["style_strength"], "weirdness": spec["weirdness"], "cfg": plan["cfg"],
            "temperature": plan["temperature"], "top_k": plan["top_k"], "diffusion_steps": plan["diffusion_steps"],
            "reference_audio": plan["use_reference"], "stems": plan["stems"], "normalize": spec["normalize"],
            "sample_rate": rate, "channels": int(out[0][1].shape[1]), "license": ENGINE["license"],
            "license_note": "Personal, research and education use only. Not for commercial or production use (Tencent licence).",
            "commercial_use": False, "ignored": plan["ignored"], "notes": plan["notes"], "lm_steps": lm_steps,
            "frames": frames, "lyric_tokens": lyric_tokens, "description_tokens": desc_tokens,
            "peak_vram_mb": peak_alloc, "peak_reserved_mb": peak_reserved, "audio_stats": stats, "timings": timings,
        }


def seed_everything(seed: int) -> None:
    import numpy as np
    import torch
    random.seed(seed)
    np.random.seed(seed % (2 ** 32))
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


if __name__ == "__main__":
    main(LevoWorker)
