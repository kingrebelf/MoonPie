"""The fast Chatterbox token loop (cb_fast.py) against the stock one, with a small random T3 on the CPU.

Needs torch, transformers and chatterbox-tts (the voice environment); skipped elsewhere. To run it there without
installing pytest into that environment:
  PYTHONPATH=workers/.venv/lib/python3.11/site-packages <voice env>/bin/python -m pytest workers/voice/tests/test_cb_fast.py
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("transformers")
pytest.importorskip("chatterbox.models.t3.t3")

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import cb_fast  # noqa: E402
from chatterbox.models.t3 import llama_configs  # noqa: E402
from chatterbox.models.t3.modules.cond_enc import T3Cond  # noqa: E402
from chatterbox.models.t3.modules.t3_config import T3Config  # noqa: E402
from chatterbox.models.t3.t3 import T3  # noqa: E402

STOCK = getattr(T3.inference, "moonpie_stock", T3.inference)
START, STOP, VOCAB = 10, 11, 14


def tiny_t3(stop_bias: float = 0.0) -> T3:
    llama_configs.LLAMA_CONFIGS["moonpie_test_tiny"] = dict(
        llama_configs.LLAMA_520M_CONFIG_DICT, hidden_size=64, intermediate_size=128, num_hidden_layers=2,
        num_attention_heads=4, num_key_value_heads=4, head_dim=16)
    hp = T3Config.english_only()
    hp.llama_config_name = "moonpie_test_tiny"
    hp.start_speech_token, hp.stop_speech_token, hp.speech_tokens_dict_size = START, STOP, VOCAB
    hp.max_speech_tokens = 300
    hp.use_perceiver_resampler = False
    torch.manual_seed(0)
    t3 = T3(hp).eval()
    with torch.no_grad():
        t3.speech_head.weight.mul_(20)                 # sharper distributions, so penalty and min-p matter
        t3.speech_head.weight[STOP] += stop_bias
    return t3


def cond() -> T3Cond:
    g = torch.Generator().manual_seed(1)
    return T3Cond(speaker_emb=torch.randn(1, 256, generator=g), cond_prompt_speech_tokens=None,
                  emotion_adv=0.5 * torch.ones(1, 1, 1))


def text() -> torch.Tensor:
    row = torch.tensor([255, 5, 9, 33, 7, 0])
    return torch.stack([row, row])


def run(fn, t3, seed, **kw):
    torch.manual_seed(seed)
    args = dict(t3_cond=cond(), text_tokens=text(), max_new_tokens=120, temperature=0.8, cfg_weight=0.5,
                repetition_penalty=1.2, min_p=0.05, top_p=1.0)
    args.update(kw)
    out = fn(t3, **args)
    return out, torch.rand(4)                          # what the next user of the generator would draw


@pytest.mark.parametrize("lean", [True, False])
@pytest.mark.parametrize("kw", [{}, {"top_p": 0.8}, {"min_p": 0.0, "repetition_penalty": 2.0}, {"temperature": 1.0}])
def test_fast_loop_gives_the_stock_tokens_and_leaves_the_same_random_state(kw, lean):
    t3 = tiny_t3(stop_bias=0.4)
    assert cb_fast.lean_ok(t3.tfmr)
    stopped = 0
    for seed in range(12):
        want, want_next = run(STOCK, t3, seed, **kw)
        got, got_next = run(cb_fast.fast_inference, t3, seed, lean=lean, **kw)
        assert torch.equal(got, want), seed
        assert torch.equal(got_next, want_next), seed
        stopped += int(want[0, -1] == STOP)
    assert stopped >= 3                               # the end-of-speech path was exercised


def test_stop_token_is_cut_where_it_was_sampled_whatever_the_check_interval():
    t3 = tiny_t3(stop_bias=0.4)
    for seed in range(8):
        want, _ = run(STOCK, t3, seed)
        for every in (1, 3, 8, 50):
            got, _ = run(lambda m, **a: cb_fast.fast_inference(m, check_every=every, **a), t3, seed)
            assert torch.equal(got, want), (seed, every)
            stops = (got[0] == STOP).nonzero()
            assert len(stops) <= 1 and (len(stops) == 0 or stops[0, 0] == got.size(1) - 1)


def test_without_a_stop_token_it_runs_to_the_limit():
    t3 = tiny_t3()
    t3.hp.stop_speech_token = VOCAB + 5               # never sampled
    want, want_next = run(STOCK, t3, 3, max_new_tokens=37)
    got, got_next = run(cb_fast.fast_inference, t3, 3, max_new_tokens=37)
    assert got.shape == (1, 37) and torch.equal(got, want) and torch.equal(got_next, want_next)


def test_install_dispatches_and_falls_back(monkeypatch, capsys):
    t3 = tiny_t3(stop_bias=0.4)
    want, want_next = run(STOCK, t3, 5)
    cb_fast.install()
    try:
        assert getattr(T3.inference, "moonpie_fast", False)
        got, got_next = run(T3.inference, t3, 5)
        assert torch.equal(got, want) and torch.equal(got_next, want_next)

        def broken(*_a, **_k):
            torch.rand(100)                           # consumes random numbers, then fails
            raise RuntimeError("boom")

        monkeypatch.setattr(cb_fast, "fast_inference", broken)
        got, got_next = run(T3.inference, t3, 5)      # the stock loop, from the same random state
        assert torch.equal(got, want) and torch.equal(got_next, want_next)
        assert "stock loop" in capsys.readouterr().err

        def oom(*_a, **_k):
            raise RuntimeError("CUDA out of memory. Tried to allocate")

        monkeypatch.setattr(cb_fast, "fast_inference", oom)
        with pytest.raises(RuntimeError, match="out of memory"):
            run(T3.inference, t3, 5)
    finally:
        cb_fast.uninstall()
    assert T3.inference is STOCK


def test_fp16_step_runs_and_stays_close():
    """fp16 changes the numbers, so only its shape and closeness to the fp32 step are checked (on the CPU)."""
    from transformers.cache_utils import DynamicCache
    t3 = tiny_t3()
    x = torch.randn(2, 9, 64)
    outs = []
    for fp16 in (False, True):
        cache = DynamicCache()
        t3.tfmr(inputs_embeds=x, past_key_values=cache, use_cache=True)
        step = cb_fast.LeanStep(t3.tfmr, cache, 9, 4, fp16=fp16)
        outs.append(torch.cat([step(torch.randn(2, 1, 64, generator=torch.Generator().manual_seed(k))) for k in range(3)], 1))
    ref = t3.tfmr(inputs_embeds=torch.cat([x] + [torch.randn(2, 1, 64, generator=torch.Generator().manual_seed(k)) for k in range(3)], 1)).last_hidden_state[:, 9:]
    assert torch.allclose(outs[0], ref, atol=1e-5)
    assert outs[1].dtype == torch.float32 and torch.allclose(outs[1], ref, atol=5e-2)


def test_calls_it_was_not_written_for_use_the_stock_loop():
    t3 = tiny_t3()
    base = dict(text_tokens=text(), max_new_tokens=10)
    assert cb_fast.usable(t3, base)
    assert not cb_fast.usable(t3, {**base, "text_tokens": text()[:1]})
    assert not cb_fast.usable(t3, {**base, "initial_speech_tokens": torch.tensor([[START]])})
    assert not cb_fast.usable(t3, {**base, "max_new_tokens": None})
    t3.hp.text_tokens_dict_size = 2352                 # the multilingual model
    assert not cb_fast.usable(t3, base)


def test_flags():
    assert cb_fast.wanted({}) == (False, False)
    assert cb_fast.wanted({"MOONPIE_VOICE_CB_FP16": "1"}) == (False, False)
    assert cb_fast.wanted({"MOONPIE_VOICE_CB_FAST": "1"}) == (True, False)
    assert cb_fast.wanted({"MOONPIE_VOICE_CB_FAST": "yes", "MOONPIE_VOICE_CB_FP16": "on"}) == (True, True)


@pytest.mark.skipif(not torch.cuda.is_available(), reason="CUDA graphs need a GPU")
def test_cuda_graph_step_gives_the_stock_tokens():
    t3 = tiny_t3(stop_bias=0.4).cuda()

    def on_gpu(fn):
        def call(m, **a):
            a["t3_cond"] = a["t3_cond"].to(device="cuda")
            a["text_tokens"] = a["text_tokens"].cuda()
            return fn(m, **a)
        return call

    for seed in range(6):
        torch.cuda.manual_seed_all(seed)
        want, _ = run(on_gpu(STOCK), t3, seed)
        torch.cuda.manual_seed_all(seed)
        got, _ = run(on_gpu(cb_fast.fast_inference), t3, seed)
        assert torch.equal(got, want), seed
    assert cb_fast.Graphs.get(t3.tfmr, 2, False) is not None
