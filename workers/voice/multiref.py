"""Voice conditioning from many recordings of one person (a voice profile), for Chatterbox and Chatterbox Multilingual.

Chatterbox's own `prepare_conditionals(path)` reads one clip: the first 6 s give the T3 speech prompt, the first 10 s
the S3Gen prompt (tokens and mel), and the speaker is described by two embeddings of that same clip (the voice
encoder's for T3, CAM++'s x-vector for S3Gen). One clip is a noisy estimate of a voice: a cold, a microphone, a
mood. With a profile we keep the prompts of the best clip (they set the recording quality and the delivery) and
describe the speaker by the mean of both embeddings over every kept clip, which is what speaker verification does
to enrol a speaker. `docs/benchmarks/voice-cloning.md` has the measured effect.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Sequence

#: Clips longer than this are cut for the embeddings (an hour of audio would not describe the voice better).
EMBED_MAX_SECONDS = 30.0
#: At most this much audio in all goes into the mean embeddings.
EMBED_TOTAL_SECONDS = 300.0


def references_key(paths: Sequence[str]) -> str:
    """A stable cache key for a set of reference files (paths, sizes and modification times)."""
    h = hashlib.sha256()
    for path in paths:
        p = Path(path)
        try:
            st = p.stat()
            h.update(f"{p}|{st.st_size}|{int(st.st_mtime)}\n".encode())
        except OSError:
            h.update(f"{p}|missing\n".encode())
    return h.hexdigest()


def load_clips(paths: Sequence[str], rate: int, max_seconds: float = EMBED_MAX_SECONDS,
               total_seconds: float = EMBED_TOTAL_SECONDS) -> list[tuple[int, Any]]:
    """(index in `paths`, float32 mono at `rate`) of each readable file of at least 0.5 s, each cut to
    `max_seconds`, until `total_seconds` are read."""
    import librosa
    clips, total = [], 0.0
    for index, path in enumerate(paths):
        try:
            wav, _ = librosa.load(path, sr=rate, mono=True)
        except Exception:  # noqa: BLE001 - an unreadable extra reference is skipped, not fatal
            continue
        wav = wav[: int(max_seconds * rate)]
        if len(wav) < rate // 2:
            continue
        clips.append((index, wav))
        total += len(wav) / rate
        if total >= total_seconds:
            break
    return clips


def central_index(utterance_embeds, seconds: Sequence[float], min_seconds: float = 4.0) -> int:
    """The clip whose embedding is closest to the speaker's mean (the most typical recording of the voice), among
    clips of at least `min_seconds` (a prompt needs some length); the first clip when none is long enough."""
    import numpy as np
    e = np.asarray(utterance_embeds, dtype=np.float64)
    e = e / (np.linalg.norm(e, axis=1, keepdims=True) + 1e-9)
    mean = e.mean(axis=0)
    mean /= np.linalg.norm(mean) + 1e-9
    scores = e @ mean
    long_enough = [i for i, s in enumerate(seconds) if s >= min_seconds]
    if not long_enough:
        return 0
    return max(long_enough, key=lambda i: float(scores[i]))


def prepare_multi_conditionals(model: Any, paths: Sequence[str], exaggeration: float = 0.5,
                               choose_prompt: bool = True) -> dict[str, Any]:
    """Set `model.conds` from a voice profile: speaker embeddings averaged over every clip in `paths`, prompts from
    one clip: the most typical one (`choose_prompt`), else `paths[0]`. Works for ChatterboxTTS and
    ChatterboxMultilingualTTS (same conditioning API)."""
    import numpy as np
    import torch
    from chatterbox.models.s3tokenizer import S3_SR

    if not paths:
        raise ValueError("no reference clips")
    paths = list(paths)
    loaded = load_clips(paths, S3_SR) if len(paths) > 1 else []
    clips16 = [clip for _, clip in loaded]
    if len(clips16) < 2:
        model.prepare_conditionals(paths[0], exaggeration=exaggeration)
        return {"references": 1, "embedding_seconds": None, "prompt": 0}
    utt = model.ve.embeds_from_wavs(clips16, sample_rate=S3_SR)
    prompt = central_index(utt, [len(c) / S3_SR for c in clips16]) if choose_prompt else 0
    model.prepare_conditionals(paths[loaded[prompt][0]], exaggeration=exaggeration)
    # T3: the voice encoder's speaker embedding over all clips (mean of utterance embeddings, L2-normed, as as_spk).
    spk = np.asarray(utt, dtype=np.float32).mean(axis=0)
    spk /= np.linalg.norm(spk) + 1e-9
    ve = torch.from_numpy(spk)
    ve = ve.reshape(1, -1).to(model.device, dtype=model.conds.t3.speaker_emb.dtype)
    model.conds.t3.speaker_emb = ve
    # S3Gen: the mean CAM++ x-vector (the decoder's speaker condition).
    with torch.inference_mode():
        vectors = []
        for clip in clips16:
            x = torch.from_numpy(clip).float().unsqueeze(0).to(model.device)
            vectors.append(model.s3gen.speaker_encoder.inference(x).float())
        mean = torch.cat(vectors, dim=0).mean(dim=0, keepdim=True)
    ref = model.conds.gen
    ref["embedding"] = mean.to(ref["embedding"].device, dtype=ref["embedding"].dtype)
    seconds = round(sum(len(c) for c in clips16) / S3_SR, 1)
    return {"references": len(clips16), "embedding_seconds": seconds, "prompt": loaded[prompt][0]}
