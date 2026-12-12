"""Speech voice models (speech_finetune.py): cutting recordings into pieces, the markers, the speech-token loss on a
tiny Chatterbox T3 (one Llama layer), and a short run that lowers the loss and leaves T3's weights as they were.

Needs torch, transformers and chatterbox-tts (skipped without them). The chatterbox package's __init__ (which loads
the whole TTS stack) is bypassed: only chatterbox.models.t3 is imported.
"""
from __future__ import annotations

import importlib.util
import os
import sys
import types
from pathlib import Path

import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("transformers")
pytest.importorskip("einops")
HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "common"))

import speech_finetune as S  # noqa: E402
from moonpie_worker import lora_lite  # noqa: E402


def tiny_t3():
    spec = importlib.util.find_spec("chatterbox")
    if spec is None:
        pytest.skip("chatterbox-tts is not installed")
    if "chatterbox" not in sys.modules:
        pkg = types.ModuleType("chatterbox")
        pkg.__path__ = [os.path.dirname(spec.origin)]
        sys.modules["chatterbox"] = pkg
    from chatterbox.models.t3 import llama_configs
    from chatterbox.models.t3.modules.t3_config import T3Config
    import chatterbox.models.t3.t3 as t3mod
    tiny = dict(llama_configs.LLAMA_CONFIGS["Llama_520M"], num_hidden_layers=1, intermediate_size=64)
    llama_configs.LLAMA_CONFIGS["tiny"] = tiny   # the same dict t3.py and t3_config.py read
    hp = T3Config.english_only()
    hp.llama_config_name = "tiny"
    torch.manual_seed(0)
    from chatterbox.models.t3.modules.cond_enc import T3Cond
    model = t3mod.T3(hp)
    cond = T3Cond(speaker_emb=torch.randn(1, hp.speaker_embed_size), cond_prompt_speech_tokens=torch.randint(0, 6561, (1, 20)),
                  emotion_adv=0.5 * torch.ones(1, 1, 1))
    return model, cond


def test_plan_pieces():
    segs = [(0.0, 4.0, "one"), (4.0, 9.0, " two"), (9.0, 15.0, "three"), (15.0, 50.0, "far too long"), (50.0, 51.0, "x")]
    assert S.plan_pieces(segs, 10.0) == [(0.0, 9.0, "one two"), (9.0, 15.0, "three")]
    assert S.plan_pieces([(0.0, 1.0, "hi")], 10) == []          # under 1.5 s
    assert S.auto_steps(10, 4) == 100 and S.auto_steps(1000, 4) == 1500 and S.auto_steps(60, 4) == 225


def test_markers():
    class HP:
        start_text_token, stop_text_token, start_speech_token, stop_speech_token = 255, 0, 6561, 6562
    t, s = S.with_markers(torch.tensor([5, 6]), torch.tensor([[1, 2, 3]]), HP)
    assert t.tolist() == [255, 5, 6, 0] and s.tolist() == [6561, 1, 2, 3, 6562]


def test_loss_and_short_run_keep_base():
    t3, cond = tiny_t3()
    base = {k: v.clone() for k, v in t3.state_dict().items()}
    g = torch.Generator().manual_seed(1)
    pieces = []
    for _ in range(2):
        t, s = S.with_markers(torch.randint(1, 700, (8,), generator=g), torch.randint(0, 6561, (30,), generator=g), t3.hp)
        pieces.append(S.Piece(t, s, 1.2, "x"))
    loss0 = float(S.speech_loss(t3, cond, pieces[0].text_tokens[None], pieces[0].speech_tokens[None]))
    assert 7 < loss0 < 11      # about ln(8194) for an untrained head
    names = lora_lite.linear_names(t3, S.TARGETS)
    assert len(names) == 7 and all(n.startswith("tfmr.layers.0.") for n in names)
    seen = []
    result = S.train_loop(t3, cond, pieces, steps=40, accumulate=2, learning_rate=5e-3, rank=8, alpha=16, device="cpu",
                          autocast=False, on_step=lambda st, l, ema: seen.append(l))
    assert result["steps"] == 40 and seen[-1] < seen[0]
    lora_lite.strip(t3)
    for k, v in t3.state_dict().items():
        assert torch.equal(v, base[k]), k
