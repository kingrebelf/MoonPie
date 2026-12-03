"""GRPO reward functions (packages/shared/src/training.ts GRPO_REWARDS). Pure Python.

Each function follows TRL's reward signature: f(prompts, completions, **row_columns) -> list[float], where a completion
is a string or a conversational list ([{role: assistant, content}]) and the row's `answer` column arrives as `answer`.
All rewards lie in [0, 1]; the run's `weight` per reward becomes GRPOConfig.reward_weights (the weighted sum).

    exact      1 when the extracted answer equals the row's answer (case, spaces and trailing punctuation ignored)
    contains   1 when the row's answer appears in the completion
    numeric    1 when the last number of the extracted answer equals the last number of the row's answer
    regex      1 when the completion matches `pattern` (Python re, DOTALL)
    format     1 when the completion is exactly the tags of `pattern` in order ("think,answer":
               <think>...</think> <answer>...</answer>), else 0
    xml_tags   soft format: the share of the tags in `pattern` that open and close exactly once
    length     1 - |len - target| / target, floored at 0 (characters)
    no_repeat  the share of distinct word 3-grams (1 = no repetition)

The "extracted answer" is the content of the last <answer>...</answer> when present, else the completion with any
<think>...</think> removed. A row answer in GSM8K style ("... #### 42") is compared by its part after "####".
"""
from __future__ import annotations

import re
from typing import Any, Callable

REWARD_TYPES = ("exact", "contains", "numeric", "regex", "format", "length", "xml_tags", "no_repeat")
MAX_SCAN = 20_000  # characters of a completion the regex rewards look at
_NUMBER = re.compile(r"-?\d[\d,]*(?:\.\d+)?(?:[eE][-+]?\d+)?|-?\.\d+")
_THINK = re.compile(r"<think>.*?(</think>|$)", re.DOTALL)


def completion_text(completion: Any) -> str:
    if isinstance(completion, str):
        return completion
    if isinstance(completion, list):
        parts = [m.get("content", "") for m in completion if isinstance(m, dict)]
        return "".join(p if isinstance(p, str) else str(p) for p in parts)
    if isinstance(completion, dict):
        return str(completion.get("content", ""))
    return "" if completion is None else str(completion)


def extract_answer(text: str) -> str:
    found = re.findall(r"<answer>(.*?)</answer>", text, re.DOTALL)
    if found:
        return found[-1].strip()
    return _THINK.sub("", text).strip()


def reference_answer(answer: Any) -> str:
    text = "" if answer is None else str(answer)
    if "####" in text:
        text = text.rsplit("####", 1)[1]
    return text.strip()


def normalise(text: str) -> str:
    text = re.sub(r"\s+", " ", text.strip().lower())
    text = re.sub(r"^\$|\$$", "", text)
    return text.strip(" .,!;:\"'`")


def last_number(text: str) -> float | None:
    found = _NUMBER.findall(text)
    if not found:
        return None
    try:
        return float(found[-1].replace(",", ""))
    except ValueError:
        return None


def score_exact(text: str, answer: Any) -> float:
    ref = reference_answer(answer)
    if not ref:
        return 0.0
    return 1.0 if normalise(extract_answer(text)) == normalise(ref) else 0.0


def score_contains(text: str, answer: Any) -> float:
    ref = normalise(reference_answer(answer))
    if not ref:
        return 0.0
    return 1.0 if ref in normalise(text) else 0.0


def score_numeric(text: str, answer: Any) -> float:
    want = last_number(reference_answer(answer))
    got = last_number(extract_answer(text))
    if want is None or got is None:
        return 0.0
    return 1.0 if abs(want - got) <= 1e-6 * max(1.0, abs(want)) else 0.0


def score_regex(text: str, pattern: re.Pattern) -> float:
    return 1.0 if pattern.search(text[:MAX_SCAN]) else 0.0


def tags_of(pattern: str | None) -> list[str]:
    tags = [t.strip().strip("<>/") for t in (pattern or "think,answer").split(",")]
    return [t for t in tags if t]


def format_regex(tags: list[str]) -> re.Pattern:
    body = r"\s*".join(rf"<{re.escape(t)}>.*?</{re.escape(t)}>" for t in tags)
    return re.compile(rf"^\s*{body}\s*$", re.DOTALL)


def score_format(text: str, compiled: re.Pattern) -> float:
    return 1.0 if compiled.match(text[:MAX_SCAN]) else 0.0


def score_xml_tags(text: str, tags: list[str]) -> float:
    if not tags:
        return 0.0
    text = text[:MAX_SCAN]
    good = sum(1 for t in tags if text.count(f"<{t}>") == 1 and text.count(f"</{t}>") == 1
               and text.find(f"<{t}>") < text.find(f"</{t}>"))
    return good / len(tags)


def score_length(text: str, target: int) -> float:
    target = max(1, int(target))
    return max(0.0, 1.0 - abs(len(text) - target) / target)


def score_no_repeat(text: str, n: int = 3) -> float:
    words = text.split()
    if len(words) < n + 1:
        return 1.0
    grams = [tuple(words[i:i + n]) for i in range(len(words) - n + 1)]
    return len(set(grams)) / len(grams)


def make_reward(spec: dict[str, Any], index: int = 0) -> Callable[..., list[float]]:
    """One TRL reward function for a GrpoReward {type, weight, pattern?, target?}. Its __name__ is `<type>` (with a
    suffix when the same type appears twice), which TRL logs as rewards/<name>/mean."""
    kind = spec["type"]
    if kind not in REWARD_TYPES:
        raise ValueError(f"unknown reward type {kind!r}")
    pattern = spec.get("pattern")
    if kind == "regex":
        if not pattern:
            raise ValueError("reward regex needs a pattern")
        try:
            compiled = re.compile(pattern, re.DOTALL)
        except re.error as exc:
            raise ValueError(f"reward regex: invalid pattern ({exc})") from None

        def score(text: str, answer: Any) -> float:
            return score_regex(text, compiled)
    elif kind == "format":
        compiled_format = format_regex(tags_of(pattern))

        def score(text: str, answer: Any) -> float:
            return score_format(text, compiled_format)
    elif kind == "xml_tags":
        tags = tags_of(pattern)

        def score(text: str, answer: Any) -> float:
            return score_xml_tags(text, tags)
    elif kind == "length":
        target = int(spec.get("target") or 500)

        def score(text: str, answer: Any) -> float:
            return score_length(text, target)
    elif kind == "no_repeat":
        def score(text: str, answer: Any) -> float:
            return score_no_repeat(text)
    else:
        scorer = {"exact": score_exact, "contains": score_contains, "numeric": score_numeric}[kind]

        def score(text: str, answer: Any) -> float:
            return scorer(text, answer)

    def reward(prompts=None, completions=None, answer=None, **_kwargs) -> list[float]:
        completions = completions or []
        answers = answer if isinstance(answer, list) else [answer] * len(completions)
        return [float(score(completion_text(c), a)) for c, a in zip(completions, answers)]

    reward.__name__ = kind if index == 0 else f"{kind}_{index + 1}"
    reward.__qualname__ = reward.__name__
    return reward


def build_rewards(specs: list[dict[str, Any]]) -> tuple[list[Callable[..., list[float]]], list[float]]:
    """Reward functions and their weights for GRPOTrainer(reward_funcs=..., args=GRPOConfig(reward_weights=...))."""
    if not specs:
        raise ValueError("GRPO needs at least one reward")
    seen: dict[str, int] = {}
    funcs, weights = [], []
    for spec in specs:
        n = seen.get(spec["type"], 0)
        seen[spec["type"]] = n + 1
        funcs.append(make_reward(spec, n))
        weights.append(float(spec.get("weight", 1.0)))
    return funcs, weights
