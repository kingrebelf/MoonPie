"""Speech voice models: a LoRA on Chatterbox's T3 trained on one person's recordings (op `finetune_speech` of the
voice worker, docs/VOICE-PROFILES.md "Speech voice models").

Zero-shot cloning copies a voice's timbre from a few seconds; a speech model also learns how the person speaks (accent,
rhythm, how they end a sentence) from minutes of their recordings. Only T3 (text -> speech tokens) is trained: the
decoder (S3Gen) already renders the timbre from the reference, and leaving it alone keeps the sound clean.

1. The kept speech recordings are cut into pieces of at most `max_piece_s` at Whisper's segment boundaries (the
   worker's own faster-whisper, with timestamps), each with its own words; pieces under 1.5 s are dropped.
2. Each piece -> S3 speech tokens (25 a second) and Chatterbox's text tokens; the conditioning (speaker embedding and
   speech prompt) is the voice profile's own, made the way speaking makes it (several references: averaged).
3. LoRA on the Llama backbone's attention and MLP projections (lora_lite), next-token cross-entropy on the speech
   tokens only, one piece per step (no padding between text and speech, which inference never sees), gradients
   accumulated over `accumulate` pieces, fp16 autocast with loss scaling on a V100.
4. The adapter (about 20-40 MB) is merged into T3 when that voice speaks with engine chatterbox, and taken out exactly
   afterwards (the original weights are kept).

The loss and the batching are tested on a tiny T3 on the CPU (tests/test_speech_finetune.py).
"""
from __future__ import annotations

import math
import random
import time
from typing import Any, Callable

TARGETS = r"tfmr\.layers\.\d+\.(self_attn\.(q_proj|k_proj|v_proj|o_proj)|mlp\.(gate_proj|up_proj|down_proj))$"
PREFIX = "t3."
MIN_PIECE_S = 1.5


# ---------------------------------------------------------------------------------------------------- pieces
def plan_pieces(segments: list[tuple[float, float, str]], max_seconds: float) -> list[tuple[float, float, str]]:
    """Join consecutive Whisper segments (start, end, text) into pieces of at most `max_seconds` (a single longer
    segment is kept whole only if it fits; otherwise dropped). Pieces shorter than MIN_PIECE_S are dropped."""
    out: list[tuple[float, float, str]] = []
    cur: list[tuple[float, float, str]] = []

    def flush() -> None:
        if cur:
            start, end = cur[0][0], cur[-1][1]
            text = " ".join(t.strip() for _, _, t in cur if t.strip())
            if end - start >= MIN_PIECE_S and text:
                out.append((round(start, 3), round(end, 3), text))
        cur.clear()

    for seg in segments:
        start, end, text = seg
        if end - start > max_seconds:
            flush()
            continue
        if cur and end - cur[0][0] > max_seconds:
            flush()
        cur.append(seg)
    flush()
    return out


def auto_steps(pieces: int, accumulate: int, passes: int = 15) -> int:
    """Optimizer steps for about `passes` passes over the pieces, 100 to 1500."""
    return max(100, min(1500, math.ceil(pieces * passes / max(1, accumulate))))


# ---------------------------------------------------------------------------------------------------- the maths
class Piece:
    def __init__(self, text_tokens, speech_tokens, seconds: float, text: str):
        self.text_tokens, self.speech_tokens, self.seconds, self.text = text_tokens, speech_tokens, seconds, text


def with_markers(text_tokens, speech_tokens, hp):
    """[sot] text [eot] and [sos] speech [eos] as 1-D long tensors."""
    import torch
    t = torch.cat([torch.tensor([hp.start_text_token]), text_tokens.view(-1).long(), torch.tensor([hp.stop_text_token])])
    s = torch.cat([torch.tensor([hp.start_speech_token]), speech_tokens.view(-1).long(), torch.tensor([hp.stop_speech_token])])
    return t, s


def speech_loss(t3, cond, text_tokens, speech_tokens):
    """Next-token cross-entropy of the speech tokens of one piece (batch of 1). text/speech: [1, L] with markers."""
    import torch
    import torch.nn.functional as F
    embeds, len_cond = t3.prepare_input_embeds(t3_cond=cond, text_tokens=text_tokens, speech_tokens=speech_tokens)
    out = t3.tfmr(inputs_embeds=embeds, use_cache=False, return_dict=True, output_hidden_states=False)
    hidden = out.last_hidden_state
    start = len_cond + text_tokens.size(1)
    speech_hidden = hidden[:, start:start + speech_tokens.size(1) - 1]
    logits = t3.speech_head(speech_hidden).float()
    return F.cross_entropy(logits.reshape(-1, logits.size(-1)), speech_tokens[:, 1:].reshape(-1))


def train_loop(t3, cond, pieces: list[Piece], *, steps: int, accumulate: int, learning_rate: float, rank: int,
               alpha: float, device, autocast: bool, seed: int = 0, warmup: int = 10, grad_clip: float = 1.0,
               on_step: Callable[[int, float, float], None] | None = None,
               cancelled: Callable[[], bool] = lambda: False) -> dict:
    """Train a LoRA on `t3` in place (it stays injected; the caller saves and strips it)."""
    import torch
    from moonpie_worker import lora_lite
    if not pieces:
        raise ValueError("no usable pieces of speech")
    wrapped = lora_lite.inject(t3, TARGETS, rank, alpha, dropout=0.05)
    # The prompt's speech embedding is cached on the cond by T3; make it once, outside any graph.
    if cond.cond_prompt_speech_tokens is not None:
        cond.cond_prompt_speech_emb = None
        with torch.no_grad():
            t3.prepare_conditioning(cond)
        cond.cond_prompt_speech_emb = cond.cond_prompt_speech_emb.detach()
    params = list(lora_lite.parameters(wrapped))
    optimizer = torch.optim.AdamW(params, lr=learning_rate, weight_decay=0.0)
    schedule = torch.optim.lr_scheduler.LambdaLR(
        optimizer, lambda s: min(1.0, (s + 1) / max(1, warmup)) * (0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(1.0, s / max(1, steps))))))
    scaler = torch.amp.GradScaler("cuda", enabled=True) if autocast else None
    order = random.Random(seed)
    t3.train()
    ema = None
    done = 0
    for step in range(1, steps + 1):
        if cancelled():
            break
        total = 0.0
        for _ in range(accumulate):
            piece = pieces[order.randrange(len(pieces))]
            text = piece.text_tokens.unsqueeze(0).to(device)
            speech = piece.speech_tokens.unsqueeze(0).to(device)
            with torch.autocast("cuda", dtype=torch.float16, enabled=autocast):
                loss = speech_loss(t3, cond, text, speech) / accumulate
            if scaler is not None:
                scaler.scale(loss).backward()
            else:
                loss.backward()
            total += float(loss.detach())
        if scaler is not None:
            scaler.unscale_(optimizer)
        torch.nn.utils.clip_grad_norm_(params, grad_clip)
        if scaler is not None:
            scaler.step(optimizer)
            scaler.update()
        elif math.isfinite(total):
            optimizer.step()
        optimizer.zero_grad(set_to_none=True)
        schedule.step()
        if math.isfinite(total):
            ema = total if ema is None else 0.9 * ema + 0.1 * total
        done = step
        if on_step:
            on_step(step, total, ema if ema is not None else total)
    t3.eval()
    return {"wrapped": wrapped, "final_loss": ema, "steps": done}


# ---------------------------------------------------------------------------------------------------- the op
def cut_pieces(worker, clips: list[dict], max_seconds: float, ctx) -> list[tuple[Any, str, float]]:
    """Every clip -> pieces (16 kHz float32 audio, words, seconds) cut at Whisper's segment boundaries."""
    import librosa
    import numpy as np
    out = []
    for index, clip in enumerate(clips):
        ctx.check_cancelled()
        path = str(ctx.resolve_input(clip["path"], "samples"))
        y16, _ = librosa.load(path, sr=16000, mono=True)
        seconds = len(y16) / 16000
        if seconds <= max_seconds and clip.get("text"):
            spans = [(0.0, seconds, clip["text"])]
        else:
            worker.acquire(worker.stt_lock, ctx)
            try:
                segments, _ = worker.M["stt"].transcribe(y16.astype(np.float32), language=clip.get("language") or None,
                                                         beam_size=1, vad_filter=False)
                segments = [(seg.start, seg.end, seg.text) for seg in segments]   # the generator runs here
            finally:
                worker.stt_lock.release()
            spans = plan_pieces(segments, max_seconds)
        for start, end, text in spans:
            piece = y16[int(start * 16000):int(end * 16000)]
            if len(piece) >= MIN_PIECE_S * 16000:
                out.append((piece, text, len(piece) / 16000))
        ctx.progress(0.02 + 0.1 * (index + 1) / len(clips), f"cutting recordings {index + 1}/{len(clips)}")
    return out


def run(worker, spec: dict, ctx) -> dict:
    """The `finetune_speech` op: called with the worker's Chatterbox loaded, under `tts_lock`."""
    import torch
    from chatterbox.tts import punc_norm
    from moonpie_worker import Cancelled, SpecError, lora_lite
    started = time.monotonic()
    model = worker.M["cb"]
    t3 = model.t3
    device = model.device
    worker.drop_speech_adapter()
    ctx.stage("cutting the recordings", 0.02)
    raw = cut_pieces(worker, spec["samples"], float(spec.get("max_piece_s") or 20.0), ctx)
    if len(raw) < 4:
        raise SpecError(f"samples: only {len(raw)} usable pieces of speech (at least 4 are needed); record more",
                        field="samples")
    ctx.stage("tokenizing", 0.13)
    pieces: list[Piece] = []
    with torch.inference_mode():
        for audio, text, seconds in raw:
            tokens, _ = model.s3gen.tokenizer.forward([audio], max_len=None)
            speech = torch.atleast_2d(tokens)[0].to("cpu").long()
            speech = speech[speech < 6561]
            words = model.tokenizer.text_to_tokens(punc_norm(text))[0].to("cpu").long()
            t, s = with_markers(words, speech, t3.hp)
            pieces.append(Piece(t.clone(), s.clone(), seconds, text))
    refs = [str(ctx.resolve_input(r["path"], "references")) for r in spec.get("references") or []]
    ctx.stage("conditioning", 0.15)
    if len(refs) >= 2:
        from multiref import prepare_multi_conditionals
        prepare_multi_conditionals(model, refs)
    else:
        model.prepare_conditionals(refs[0] if refs else str(ctx.resolve_input(spec["samples"][0]["path"], "samples")))
    cond = model.conds.t3
    worker.M["cb_sample"] = None            # the conditioning cache no longer matches model.conds
    accumulate = int(spec.get("accumulate") or 4)
    steps = int(spec["steps"]) if spec.get("steps") else auto_steps(len(pieces), accumulate)
    rank = int(spec.get("rank") or 16)
    alpha = float(spec.get("alpha") or rank * 2)
    metrics: list[dict] = []
    tick = {"t": time.monotonic()}

    def on_step(step: int, loss: float, ema: float) -> None:
        now = time.monotonic()
        eta = round((now - tick["t"]) * (steps - step))
        tick["t"] = now
        metrics.append({"step": step, "loss": round(loss, 4), "loss_avg": round(ema, 4)})
        ctx.progress(0.17 + 0.8 * step / steps, step=step, steps=steps, loss=round(ema, 4), eta_s=eta)

    ctx.stage("training", 0.17)
    try:
        result = train_loop(t3, cond, pieces, steps=steps, accumulate=accumulate,
                            learning_rate=float(spec.get("learning_rate") or 1e-4), rank=rank, alpha=alpha,
                            device=device, autocast=str(device).startswith("cuda"), seed=int(spec.get("seed") or 0),
                            on_step=on_step, cancelled=lambda: ctx.cancelled)
        if ctx.cancelled:
            raise Cancelled()
        seconds = round(sum(p.seconds for p in pieces), 1)
        size = lora_lite.save(ctx.path("speech_adapter.safetensors"), result["wrapped"], PREFIX,
                              {"base": "ResembleAI/chatterbox t3", "steps": result["steps"], "pieces": len(pieces), "seconds": seconds})
        ctx.add_output("speech_adapter.safetensors", "model", bytes=size)
    finally:
        lora_lite.strip(t3)
        t3.eval()
        model.conds = worker.M["cb_default"]
        worker.M["cb_sample"] = None
        if str(device).startswith("cuda"):
            torch.cuda.empty_cache()
    return {"steps": result["steps"], "final_loss": result["final_loss"], "pieces": len(pieces), "audio_seconds": seconds,
            "rank": rank, "alpha": alpha, "samples": len(spec["samples"]),
            "elapsed_seconds": round(time.monotonic() - started, 1), "base_model": "ResembleAI/chatterbox (T3)",
            "license": "MIT"}
