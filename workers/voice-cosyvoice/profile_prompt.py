"""CosyVoice 3 conditioning from a voice profile (many clips of one person, with their transcripts).

Without a transcript CosyVoice can only clone "cross-lingually": the prompt clip gives the timbre and the flow prompt,
but the language model never hears how the words of the prompt sound. With the clip's transcript (the voice
profile's ASR) it runs its real zero-shot mode, where the LM continues the prompt's speech. The speaker embedding
(CAM++, used by both the LM and the flow) is the mean over every clip of the profile rather than the prompt clip's
alone. `docs/benchmarks/voice-cloning.md` has the measured effect.
"""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Sequence

SYSTEM = "You are a helpful assistant."
END = "<|endofprompt|>"
#: CosyVoice's own limit for a prompt clip is 30 s; a long prompt costs LM context on every sentence.
PROMPT_MAX_SECONDS = 15.0


def profile_key(prompt: str, text: str, refs: Sequence[str]) -> str:
    h = hashlib.sha256(f"{prompt}|{text}".encode())
    for r in refs:
        p = Path(r)
        try:
            st = p.stat()
            h.update(f"{p}|{st.st_size}|{int(st.st_mtime)}".encode())
        except OSError:
            h.update(str(p).encode())
    return "mp-" + h.hexdigest()[:16]


def mean_embedding(frontend: Any, refs: Sequence[str]):
    """The mean CAM++ embedding of the readable clips (each read as CosyVoice reads a prompt)."""
    import torch
    vectors = []
    for ref in refs:
        try:
            vectors.append(frontend._extract_spk_embedding(ref))
        except Exception:  # noqa: BLE001 - an unreadable extra clip is skipped
            continue
    if not vectors:
        return None
    return torch.cat(vectors, dim=0).mean(dim=0, keepdim=True)


def central(frontend: Any, paths: Sequence[str]) -> int:
    """Index of the clip whose CAM++ embedding is closest to the mean of all of them (the most typical recording)."""
    import torch
    if len(paths) < 2:
        return 0
    e = torch.cat([frontend._extract_spk_embedding(p) for p in paths], dim=0)
    e = torch.nn.functional.normalize(e, dim=1)
    mean = torch.nn.functional.normalize(e.mean(dim=0, keepdim=True), dim=1)
    return int(torch.argmax((e @ mean.T).squeeze(1)).item())


def register_profile(model: Any, prompt_wav: str, prompt_text: str, refs: Sequence[str]) -> str:
    """Add the profile to the model's speaker table (once per set of clips) and return its id for
    `inference_zero_shot(text, '', '', zero_shot_spk_id=...)`."""
    key = profile_key(prompt_wav, prompt_text, refs)
    if key in model.frontend.spk2info:
        return key
    model.add_zero_shot_spk(f"{SYSTEM}{END}{prompt_text.strip()}", prompt_wav, key)
    if len(refs) > 1:
        mean = mean_embedding(model.frontend, refs)
        if mean is not None:
            info = model.frontend.spk2info[key]
            info["llm_embedding"] = mean.to(info["llm_embedding"].device)
            info["flow_embedding"] = mean.to(info["flow_embedding"].device)
    return key
