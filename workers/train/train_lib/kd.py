"""Knowledge distillation by probabilities (method distill, distill_mode "logits").

loss = (1 - alpha) * CE(student, labels) + alpha * T^2 * KL(softmax(teacher / T) || softmax(student / T))

The KL is averaged over the tokens that carry a label (labels != -100, shifted like the causal LM loss), so prompt
tokens masked by train_on_responses_only are not distilled either. Teacher and student must share the tokenizer; when
their output layers are padded to different sizes, only the common vocabulary is compared.
"""
from __future__ import annotations

from typing import Any


def kd_loss(student_logits, teacher_logits, labels, ce_loss, alpha: float, temperature: float):
    import torch
    import torch.nn.functional as F

    s = student_logits[:, :-1, :]
    t = teacher_logits[:, :-1, :].to(s.device)
    mask = labels[:, 1:] != -100
    vocab = min(s.size(-1), t.size(-1))
    s = s[..., :vocab].float() / temperature
    t = t[..., :vocab].float() / temperature
    s_logp = F.log_softmax(s, dim=-1)
    t_logp = F.log_softmax(t, dim=-1)
    per_token = (t_logp.exp() * (t_logp - s_logp)).sum(-1)
    denom = mask.sum().clamp(min=1)
    kl = (per_token * mask).sum() / denom
    if ce_loss is None:
        ce_loss = torch.zeros((), device=kl.device)
    return (1.0 - alpha) * ce_loss + alpha * kl * (temperature ** 2), kl


def same_vocabulary(student_tok: Any, teacher_tok: Any) -> tuple[bool, str]:
    """Distillation by logits needs token i to mean the same in both models."""
    try:
        a, b = student_tok.get_vocab(), teacher_tok.get_vocab()
    except Exception as exc:  # noqa: BLE001
        return False, f"cannot read the vocabularies ({exc})"
    if a == b:
        return True, f"{len(a)} tokens"
    only_a = len(set(a) - set(b))
    only_b = len(set(b) - set(a))
    moved = sum(1 for k, v in a.items() if k in b and b[k] != v)
    return False, (f"the teacher's tokenizer differs from the student's ({len(a)} vs {len(b)} tokens, {only_a} only in "
                   f"the student, {only_b} only in the teacher, {moved} with other ids)")
