"""A faster token loop for the English Chatterbox model (chatterbox-tts 0.1.4), behind `MOONPIE_VOICE_CB_FAST=1`.

Chatterbox's T3 writes speech tokens one per step. On the production machine (Xeon E5-2699 v3 at 2.3 GHz, V100) one
PyTorch operation costs about 17 us to launch, a step of the stock loop is about 1000 of them (35 ms; the GPU work of
a step is a few ms), so the launches are the step (docs/benchmarks/voice-throughput.md). This loop computes the same
numbers with far fewer launches:

- The backbone step (`LeanStep`) is the tensor operations `LlamaModel.forward` performs for one new token with SDPA
  attention, in the same order, without the module calls, argument handling and cache bookkeeping around them; and
  on CUDA (`Graphs`) everything between two attention calls is replayed from CUDA graphs captured once per model,
  so a step launches about 5 operations per layer instead of about 30. Only the KV-cache append and the attention,
  whose shapes grow each step, run eagerly. The graphs are checked against the eager step once and used only if
  every number matches.
- No GPU-to-CPU sync per token: the end-of-speech check is a tensor kept on the GPU and read back every
  `CHECK_EVERY` steps; the few tokens sampled after the stop token are cut off, and the random generator is put back
  to where it was right after the stop token, so the next sentence (and S3Gen) see the stream the stock loop leaves.
- The tokens go into a preallocated tensor instead of a `torch.cat` per step; the repetition penalty uses a running
  "seen" mask over the vocabulary instead of gathering and scattering the whole history (same values: the stock
  processor penalises each seen token once); no 31 hidden-state tensors per step; the min-p filter skips the argsort
  it uses only to keep the top token (which it never removes); top-p at 1.0 (the worker's default, "off") is
  skipped, as it can only drop tokens whose probability is already 0.

A seed gives the same tokens as the stock loop: tests/test_cb_fast.py checks this against the stock loop with a
small model on the CPU, and the benchmark checked it on the V100.

`MOONPIE_VOICE_CB_FP16=1` (only with the fast loop) runs the backbone's matrix products and attention in fp16 (the
residual stream and norms stay fp32), on an fp16 copy of the weights (about 1 GB more VRAM). That changes the numbers,
so a seed gives a different take than in fp32; see the benchmark before turning it on.

The multilingual model keeps the stock loop (its alignment analyzer reads attention weights every step), and so does
any call this loop was not written for (initial speech tokens, no CFG copy). If the fast loop fails for any reason
other than running out of memory, the random state is restored and the stock loop speaks the sentence.
"""
from __future__ import annotations

import os
import sys

ENV_FAST = "MOONPIE_VOICE_CB_FAST"
ENV_FP16 = "MOONPIE_VOICE_CB_FP16"

#: Steps between two reads of the end-of-speech flag (each read is one GPU-to-CPU sync).
CHECK_EVERY = 8

_installed = False
_warned: set[str] = set()


def _on(value: str | None) -> bool:
    return (value or "").strip().lower() in ("1", "true", "yes", "on")


def wanted(env: dict[str, str] | None = None) -> tuple[bool, bool]:
    """(fast loop, fp16) as the environment asks for them. fp16 needs the fast loop."""
    env = os.environ if env is None else env
    fast = _on(env.get(ENV_FAST))
    return fast, fast and _on(env.get(ENV_FP16))


def install(fp16: bool = False) -> None:
    """Replace `T3.inference` with a dispatcher: the fast loop for the English model, the stock loop otherwise."""
    global _installed
    if _installed:
        return
    import torch
    from chatterbox.models.t3.t3 import T3

    stock = T3.inference

    @torch.inference_mode()
    def inference(self, **kwargs):
        if not usable(self, kwargs):
            return stock(self, **kwargs)
        rng = _rng_state(self.device)
        try:
            return fast_inference(self, fp16=fp16, **kwargs)
        except torch.cuda.OutOfMemoryError:
            raise
        except Exception as exc:  # noqa: BLE001 - the stock loop still works
            if "out of memory" in str(exc).lower():
                raise
            _warn(f"Chatterbox fast loop failed ({type(exc).__name__}: {exc}); this sentence uses the stock loop")
            _set_rng_state(self.device, rng)
            return stock(self, **kwargs)

    inference.moonpie_fast = True
    inference.moonpie_stock = stock
    T3.inference = inference
    _installed = True


def uninstall() -> None:
    """Put the stock loop back (tests)."""
    global _installed
    from chatterbox.models.t3.t3 import T3

    stock = getattr(T3.inference, "moonpie_stock", None)
    if stock is not None:
        T3.inference = stock
    _installed = False


def usable(t3, kwargs: dict) -> bool:
    """Whether a call is one the fast loop reproduces: English model, CFG pair, no extra speech prompt."""
    import torch

    if t3.hp.is_multilingual or not kwargs.get("max_new_tokens"):
        return False
    if kwargs.get("initial_speech_tokens") is not None or kwargs.get("prepend_prompt_speech_tokens") is not None:
        return False
    if kwargs.get("num_return_sequences", 1) != 1:
        return False
    text = kwargs.get("text_tokens")
    return torch.is_tensor(text) and torch.atleast_2d(text).size(0) == 2


def _warn(message: str) -> None:
    """Print a message to the worker log, each kind (its first 40 characters) once per process."""
    if message[:40] not in _warned:
        _warned.add(message[:40])
        print(message[:400], file=sys.stderr, flush=True)


def _rng_state(device):
    import torch
    return torch.cuda.get_rng_state(device) if device.type == "cuda" else torch.random.get_rng_state()


def _set_rng_state(device, state) -> None:
    import torch
    if device.type == "cuda":
        torch.cuda.set_rng_state(state, device)
    else:
        torch.random.set_rng_state(state)


def fast_inference(t3, **kwargs):
    """Same arguments and result as `T3.inference` (tokens of the conditional row, shape (1, n), ending with the stop
    token when one was sampled), plus `fp16` and `check_every`. The arguments the stock loop ignores are ignored here
    too. Runs under `torch.inference_mode()` like the stock loop."""
    import torch

    with torch.inference_mode():
        return _fast_inference(t3, **kwargs)


def _fast_inference(
    t3,
    *,
    t3_cond,
    text_tokens,
    initial_speech_tokens=None,
    prepend_prompt_speech_tokens=None,
    num_return_sequences=1,
    max_new_tokens=None,
    stop_on_eos=True,
    do_sample=True,
    temperature=0.8,
    top_p=0.95,
    min_p=0.05,
    length_penalty=1.0,
    repetition_penalty=1.2,
    cfg_weight=0.5,
    fp16: bool = False,
    lean: bool | None = None,
    graphs: bool = True,
    check_every: int = CHECK_EVERY,
):
    import torch
    from chatterbox.models.t3.t3 import _ensure_BOT_EOT
    from transformers.cache_utils import DynamicCache
    from transformers.generation.logits_process import (MinPLogitsWarper, RepetitionPenaltyLogitsProcessor,
                                                        TopPLogitsWarper)

    assert initial_speech_tokens is None and prepend_prompt_speech_tokens is None
    hp = t3.hp
    _ensure_BOT_EOT(text_tokens, hp)
    text_tokens = torch.atleast_2d(text_tokens).to(dtype=torch.long, device=t3.device)
    initial = hp.start_speech_token * torch.ones_like(text_tokens[:, :1])
    embeds, _ = t3.prepare_input_embeds(t3_cond=t3_cond, text_tokens=text_tokens, speech_tokens=initial,
                                        cfg_weight=cfg_weight)
    device = embeds.device

    # The stock loop's processors, built for their argument checks; min-p and top-p are applied below.
    RepetitionPenaltyLogitsProcessor(penalty=float(repetition_penalty))
    MinPLogitsWarper(min_p=min_p)
    top_p_warper = TopPLogitsWarper(top_p=top_p)
    penalty = float(repetition_penalty)

    bos_token = torch.tensor([[hp.start_speech_token]], dtype=torch.long, device=device)
    bos_embed = t3.speech_emb(bos_token) + t3.speech_pos_emb.get_fixed_embedding(0)
    inputs_embeds = torch.cat([embeds, torch.cat([bos_embed, bos_embed])], dim=1)

    vocab = t3.speech_head.out_features
    seen = torch.zeros(1, vocab, dtype=torch.bool, device=device)
    seen[0, hp.start_speech_token] = True          # the stock history starts with the start token
    tokens = torch.empty(1, max_new_tokens, dtype=torch.long, device=device)
    stops = torch.zeros(max_new_tokens, dtype=torch.bool, device=device)
    pos_table = t3.speech_pos_emb.emb.weight
    states = [None] * check_every                  # random state after each of the last `check_every` samples
    cfg = torch.as_tensor(cfg_weight, device=device, dtype=torch.float32)

    if lean is None:
        lean = lean_ok(t3.tfmr)
    if fp16 and not lean:
        raise ValueError("fp16 needs the lean backbone step")
    cache = DynamicCache()
    out = t3.tfmr(inputs_embeds=inputs_embeds, past_key_values=cache, use_cache=True, return_dict=True)
    logits_step = t3.speech_head(out.last_hidden_state)[:, -1, :]
    step = LeanStep(t3.tfmr, cache, inputs_embeds.size(1), max_new_tokens, fp16=fp16,
                    graphs=graphs and device.type == "cuda") if lean else None
    n = checked = 0
    stop_at = None
    for i in range(max_new_tokens):
        cond, uncond = logits_step[0:1, :], logits_step[1:2, :]
        logits = cond + cfg.to(cond.dtype) * (cond - uncond)
        logits = torch.where(seen, torch.where(logits < 0, logits * penalty, logits / penalty), logits)
        if temperature != 1.0:
            logits = logits / temperature
        if min_p > 0:
            probs = torch.softmax(logits, dim=-1)
            top_probs, _ = probs.max(dim=-1, keepdim=True)
            logits = logits.masked_fill(probs < min_p * top_probs, -float("inf"))
        if top_p < 1.0:
            logits = top_p_warper(None, logits)
        probs = torch.softmax(logits, dim=-1)
        next_token = torch.multinomial(probs, num_samples=1)     # (1, 1)
        states[i % check_every] = _rng_state(device)
        tokens[:, i:i + 1] = next_token
        seen.scatter_(1, next_token, True)
        stops[i] = next_token[0, 0] == hp.stop_speech_token
        n = i + 1
        if n - checked >= check_every or n == max_new_tokens:
            if bool(stops[checked:n].any()):
                stop_at = checked + int(torch.nonzero(stops[checked:n])[0, 0])
                break
            checked = n
        embed = t3.speech_emb(next_token) + pos_table[i + 1].view(1, 1, -1)
        embed = torch.cat([embed, embed])
        if step is not None:
            hidden = step(embed)
        else:
            hidden = t3.tfmr(inputs_embeds=embed, past_key_values=cache, use_cache=True, return_dict=True).last_hidden_state
        logits_step = t3.speech_head(hidden)[:, -1, :]

    if stop_at is None:
        return tokens[:, :n].clone()
    if stop_at != n - 1:   # samples were drawn after the stop token: rewind the generator to just after it
        _set_rng_state(device, states[stop_at % check_every])
    return tokens[:, :stop_at + 1].clone()


def lean_ok(tfmr) -> bool:
    """Whether `LeanStep` reproduces this backbone: a Llama with SDPA attention, no biases, one KV head per head."""
    cfg = tfmr.config
    attn = tfmr.layers[0].self_attn
    return (getattr(cfg, "_attn_implementation", None) == "sdpa" and not cfg.attention_bias and not cfg.mlp_bias
            and getattr(cfg, "pretraining_tp", 1) == 1 and attn.num_key_value_groups == 1
            and getattr(cfg, "hidden_act", "silu") == "silu" and not tfmr.training)


class LeanStep:
    """One decoding step of the Llama backbone (one new token in every row, on top of the KV cache the prefill left),
    written as the plain tensor operations `LlamaModel.forward` performs for it in transformers 4.46 with SDPA
    attention and no mask, in the same order, without the module calls, argument handling and cache bookkeeping
    around them.

    Why it matters: on this machine's CPU one PyTorch operation costs about 17 us to launch, a backbone step is about
    900 of them, and the GPU work of a step is a few ms. So the launches are the step. With `graphs` (CUDA only),
    everything between two attention calls (o_proj, the MLP, the norms, the next layer's q/k/v and rotary embedding)
    is replayed from a CUDA graph captured once per model; only the KV-cache append and the attention itself, whose
    shapes grow every step, run eagerly. The graphs are checked once against the eager step on the same inputs and
    used only if every number matches; otherwise the eager step is used (`Graphs.get` logs why).

    fp16: the linear layers and attention run on fp16 copies of the weights (made once per model), the residual
    stream and the norms stay fp32, like autocast. Not the same numbers as fp32.
    """

    def __init__(self, tfmr, cache, prefill_len: int, max_new: int, fp16: bool = False, graphs: bool = False):
        import torch

        self.torch, self.F = torch, torch.nn.functional
        self.tfmr, self.fp16, self.use_graphs = tfmr, fp16, graphs
        self.keys, self.values = cache.key_cache, cache.value_cache
        if fp16:
            for li in range(len(self.keys)):
                self.keys[li], self.values[li] = self.keys[li].half(), self.values[li].half()
        self.index = 0
        attn = tfmr.layers[0].self_attn
        self.heads, self.head_dim = attn.num_heads, attn.head_dim
        self.layers = _weights(tfmr, fp16)
        self.norm_w, self.norm_eps = tfmr.norm.weight, tfmr.norm.variance_epsilon
        any_ = self.keys[0]
        positions = torch.arange(prefill_len, prefill_len + max_new + 1, device=any_.device)[None]
        cos, sin = tfmr.rotary_emb(any_.float(), positions)       # (1, max_new + 1, head_dim)
        self.cos, self.sin = cos.unsqueeze(1), sin.unsqueeze(1)   # (1, 1, n, head_dim)

    def __call__(self, x):
        """x: (B, 1, dim) embeddings of the new tokens -> (B, 1, dim) final hidden states (after the last norm)."""
        i = self.index
        self.index += 1
        cos, sin = self.cos[:, :, i:i + 1], self.sin[:, :, i:i + 1]
        if self.use_graphs:
            graphs = Graphs.get(self.tfmr, x.size(0), self.fp16)
            if graphs is not None:
                return graphs.step(x, cos, sin, self.keys, self.values)
            self.use_graphs = False
        return self.eager(x, cos, sin)

    def eager(self, x, cos, sin):
        torch, F = self.torch, self.F
        cat, linear, sdpa = torch.cat, F.linear, F.scaled_dot_product_attention
        b, heads, d = x.size(0), self.heads, self.head_dim
        half = torch.float16 if self.fp16 else None
        for li, (ln1, e1, wq, wk, wv, wo, ln2, e2, wg, wu, wd) in enumerate(self.layers):
            h = _rms(x, ln1, e1)
            if half is not None:
                h = h.to(half)
            q = linear(h, wq).view(b, 1, heads, d).transpose(1, 2)
            k = linear(h, wk).view(b, 1, heads, d).transpose(1, 2)
            v = linear(h, wv).view(b, 1, heads, d).transpose(1, 2)
            q, k = _rotate(q, cos, sin), _rotate(k, cos, sin)
            if half is not None:
                q, k = q.to(half), k.to(half)
            keys = self.keys[li] = cat([self.keys[li], k], dim=-2)
            values = self.values[li] = cat([self.values[li], v], dim=-2)
            a = sdpa(q, keys, values, attn_mask=None, dropout_p=0.0, is_causal=False)
            a = a.transpose(1, 2).contiguous().view(b, 1, -1)
            x = x + linear(a, wo)
            h = _rms(x, ln2, e2)
            if half is not None:
                h = h.to(half)
            x = x + linear(F.silu(linear(h, wg)) * linear(h, wu), wd)
        return _rms(x, self.norm_w, self.norm_eps)


def _kept(tfmr) -> dict:
    """What this module keeps per model (weights lists, graphs), stored on the model so it goes away with it."""
    kept = tfmr.__dict__.get("_moonpie_cb_fast")
    if kept is None:
        kept = tfmr.__dict__["_moonpie_cb_fast"] = {}
    return kept


def _weights(tfmr, fp16: bool):
    """Per layer: (norm 1, eps, q, k, v, o, norm 2, eps, gate, up, down); the projections in fp16 when asked (one copy
    per model, kept while the model lives)."""
    kept = _kept(tfmr)
    key = ("weights", fp16)
    if key not in kept:
        def w(t):
            return t.detach().half() if fp16 else t
        kept[key] = [
            (L.input_layernorm.weight, L.input_layernorm.variance_epsilon,
             w(L.self_attn.q_proj.weight), w(L.self_attn.k_proj.weight), w(L.self_attn.v_proj.weight),
             w(L.self_attn.o_proj.weight),
             L.post_attention_layernorm.weight, L.post_attention_layernorm.variance_epsilon,
             w(L.mlp.gate_proj.weight), w(L.mlp.up_proj.weight), w(L.mlp.down_proj.weight))
            for L in tfmr.layers]
    return kept[key]


def _rms(x, weight, eps):
    """LlamaRMSNorm.forward."""
    import torch
    dtype = x.dtype
    h = x.to(torch.float32)
    h = h * torch.rsqrt(h.pow(2).mean(-1, keepdim=True) + eps)
    return weight * h.to(dtype)


def _rotate(x, cos, sin):
    """apply_rotary_pos_emb for one tensor (cos and sin already unsqueezed)."""
    import torch
    half = x.shape[-1] // 2
    return (x * cos) + (torch.cat((-x[..., half:], x[..., :half]), dim=-1) * sin)


class Graphs:
    """CUDA graphs of the parts of a backbone step between two attention calls, for one model, batch size and
    precision. Segment 0 is layer 0's norm, q/k/v and rotary embedding; segment l (1..L-1) is layer l-1's o_proj,
    residual, norm, MLP and residual followed by layer l's norm, q/k/v and rotary embedding; segment L ends with the
    final norm. They read and write fixed buffers: `x` (the residual stream), `q`/`k`/`v`, `a` (attention output),
    `cos`/`sin`, `out`."""

    @classmethod
    def get(cls, tfmr, batch: int, fp16: bool):
        made = _kept(tfmr)
        key = ("graphs", batch, fp16)
        if key not in made:
            try:
                graphs = cls(tfmr, batch, fp16)
                problem = graphs.check()
            except Exception as exc:  # noqa: BLE001 - the eager step still works
                graphs, problem = None, f"{type(exc).__name__}: {exc}"
            if problem:
                _warn(f"Chatterbox fast loop: CUDA graphs not used ({problem}); using the eager step")
                graphs = None
            made[key] = graphs
        return made[key]

    def __init__(self, tfmr, batch: int, fp16: bool):
        import torch

        self.torch, self.F, self.fp16 = torch, torch.nn.functional, fp16
        attn = tfmr.layers[0].self_attn
        self.heads, self.head_dim = heads, d = attn.num_heads, attn.head_dim
        self.batch = b = batch
        self.tfmr = tfmr
        dev = tfmr.norm.weight.device
        wd = torch.float16 if fp16 else torch.float32
        self.layers = _weights(tfmr, fp16)   # the same tensors as the eager step: no extra VRAM
        self.norm_w, self.norm_eps = tfmr.norm.weight, tfmr.norm.variance_epsilon
        dim = tfmr.config.hidden_size
        self.x = torch.zeros(b, 1, dim, device=dev)
        self.out = torch.zeros(b, 1, dim, device=dev)
        self.q, self.k, self.v = (torch.zeros(b, heads, 1, d, device=dev, dtype=wd) for _ in range(3))
        self.a = torch.zeros(b, 1, heads, d, device=dev, dtype=wd)
        self.cos, self.sin = (torch.zeros(1, 1, 1, d, device=dev) for _ in range(2))
        n = len(self.layers)
        side = torch.cuda.Stream(device=dev)
        side.wait_stream(torch.cuda.current_stream(dev))
        with torch.cuda.stream(side):
            for _ in range(2):   # warm-up outside the capture (cuBLAS handles, workspaces)
                for seg in range(n + 1):
                    self._segment(seg)
        torch.cuda.current_stream(dev).wait_stream(side)
        self.graphs, pool = [], None
        for seg in range(n + 1):
            g = torch.cuda.CUDAGraph()
            with torch.cuda.graph(g, pool=pool, capture_error_mode="thread_local"):
                self._segment(seg)
            pool = g.pool()
            self.graphs.append(g)

    def _segment(self, seg: int) -> None:
        F, torch = self.F, self.torch
        half = torch.float16 if self.fp16 else None
        b, heads, d = self.batch, self.heads, self.head_dim
        if seg > 0:
            _, _, _, _, _, wo, ln2, e2, wg, wu, wdn = self.layers[seg - 1]
            x = self.x + F.linear(self.a.view(b, 1, heads * d), wo)
            h = _rms(x, ln2, e2)
            if half is not None:
                h = h.to(half)
            x = x + F.linear(F.silu(F.linear(h, wg)) * F.linear(h, wu), wdn)
            self.x.copy_(x)
        if seg == len(self.layers):
            self.out.copy_(_rms(self.x, self.norm_w, self.norm_eps))
            return
        ln1, e1, wq, wk, wv, *_ = self.layers[seg]
        h = _rms(self.x, ln1, e1)
        if half is not None:
            h = h.to(half)
        self.q.copy_(_rotate(F.linear(h, wq).view(b, 1, heads, d).transpose(1, 2), self.cos, self.sin))
        self.k.copy_(_rotate(F.linear(h, wk).view(b, 1, heads, d).transpose(1, 2), self.cos, self.sin))
        self.v.copy_(F.linear(h, wv).view(b, 1, heads, d).transpose(1, 2))

    def step(self, x, cos, sin, keys, values):
        torch = self.torch
        cat, sdpa = torch.cat, self.F.scaled_dot_product_attention
        self.x.copy_(x)
        self.cos.copy_(cos)
        self.sin.copy_(sin)
        self.graphs[0].replay()
        for li in range(len(self.layers)):
            kk = keys[li] = cat([keys[li], self.k], dim=-2)
            vv = values[li] = cat([values[li], self.v], dim=-2)
            self.a.copy_(sdpa(self.q, kk, vv, attn_mask=None, dropout_p=0.0, is_causal=False).transpose(1, 2))
            self.graphs[li + 1].replay()
        return self.out.clone()

    def check(self) -> str | None:
        """Run the graph step and the eager step from the same random prefill for a few steps; None if every output
        is identical, else what differed."""
        torch = self.torch
        from transformers.cache_utils import DynamicCache

        gen = torch.Generator(device=self.x.device).manual_seed(0)
        dim = self.x.size(-1)
        prefill = torch.randn(self.batch, 24, dim, device=self.x.device, generator=gen)
        steps = [torch.randn(self.batch, 1, dim, device=self.x.device, generator=gen) for _ in range(4)]
        outs = []
        for graphs in (False, True):
            cache = DynamicCache()
            self.tfmr(inputs_embeds=prefill, past_key_values=cache, use_cache=True)
            lean = LeanStep(self.tfmr, cache, 24, len(steps), fp16=self.fp16, graphs=False)
            row = []
            for e in steps:
                i = lean.index
                lean.index += 1
                cos, sin = lean.cos[:, :, i:i + 1], lean.sin[:, :, i:i + 1]
                row.append(self.step(e, cos, sin, lean.keys, lean.values) if graphs else lean.eager(e, cos, sin))
            outs.append(row)
        for i, (a, b) in enumerate(zip(*outs)):
            if not torch.equal(a, b):
                return f"step {i} differs by up to {float((a - b).abs().max()):.3g}"
        return None
