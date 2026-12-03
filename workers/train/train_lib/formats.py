"""Dataset row shapes (packages/shared/src/training.ts DATASET_FORMATS) and the conversions between them. Pure Python.

    chat:          {messages: [{role, content}]}
    instruction:   {instruction, input?, output}
    completion:    {prompt, completion}
    text:          {text}
    preference:    {prompt, chosen, rejected}
    kto:           {prompt, completion, label: boolean}
    prompt_answer: {prompt, answer?}

A dataset's `mapping` maps the format's field names onto the stored columns ({"instruction": "question"}); a field
without an entry is read from the column of the same name.
"""
from __future__ import annotations

import json
import re
from typing import Any, Iterable

FORMATS = ("chat", "instruction", "completion", "text", "preference", "kto", "prompt_answer")

#: field -> required
FORMAT_FIELDS: dict[str, dict[str, bool]] = {
    "chat": {"messages": True},
    "instruction": {"instruction": True, "input": False, "output": True},
    "completion": {"prompt": True, "completion": True},
    "text": {"text": True},
    "preference": {"prompt": True, "chosen": True, "rejected": True},
    "kto": {"prompt": True, "completion": True, "label": True},
    "prompt_answer": {"prompt": True, "answer": False},
}

METHOD_FORMATS: dict[str, tuple[str, ...]] = {
    "sft": ("chat", "instruction", "completion"),
    "cpt": ("text",),
    "dpo": ("preference",),
    "orpo": ("preference",),
    "simpo": ("preference",),
    "kto": ("kto",),
    "grpo": ("prompt_answer",),
    "distill": ("chat", "instruction", "completion", "prompt_answer", "text"),
    "pretrain": ("text",),
}

ROLE_ALIASES = {"human": "user", "user": "user", "gpt": "assistant", "assistant": "assistant", "bot": "assistant",
                "model": "assistant", "chatgpt": "assistant", "system": "system", "tool": "tool", "function": "tool",
                "ipython": "tool"}


class FormatError(ValueError):
    """A row does not fit its dataset format (the message names the row and field)."""


# ---------------------------------------------------------------------------------------------------------- mapping

def apply_mapping(row: dict[str, Any], fmt: str, mapping: dict[str, str] | None = None) -> dict[str, Any]:
    """The row's values under the format's field names (missing optional fields are left out)."""
    if fmt not in FORMAT_FIELDS:
        raise FormatError(f"unknown dataset format {fmt!r}")
    mapping = mapping or {}
    out: dict[str, Any] = {}
    for field, required in FORMAT_FIELDS[fmt].items():
        column = mapping.get(field, field)
        value = row.get(column)
        if value is None or (isinstance(value, str) and not value.strip() and field not in ("input",)):
            if required:
                raise FormatError(f"field {field!r} (column {column!r}) is missing or empty")
            continue
        out[field] = value
    return out


def _text(value: Any) -> str:
    """Content as plain text: strings stay, lists of parts ({type: text, text}) are joined, others are JSON."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for part in value:
            if isinstance(part, dict):
                parts.append(str(part.get("text", part.get("content", ""))))
            else:
                parts.append(str(part))
        return "".join(parts)
    if isinstance(value, (int, float, bool)):
        return str(value)
    return json.dumps(value, ensure_ascii=False)


def normalise_messages(value: Any, require_assistant: bool = True) -> list[dict[str, str]]:
    """OpenAI ({role, content}) or ShareGPT ({from, value}) turns, possibly as a JSON string, to [{role, content}]."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError as exc:
            raise FormatError("messages is a string that is not JSON") from exc
    if isinstance(value, dict) and isinstance(value.get("messages"), list):
        value = value["messages"]
    if not isinstance(value, list) or not value:
        raise FormatError("messages must be a non-empty list of turns")
    out: list[dict[str, str]] = []
    for i, turn in enumerate(value):
        if not isinstance(turn, dict):
            raise FormatError(f"messages[{i}] is not an object")
        role = turn.get("role", turn.get("from"))
        content = turn.get("content", turn.get("value", turn.get("text")))
        role = ROLE_ALIASES.get(str(role).strip().lower()) if role is not None else None
        if role is None:
            raise FormatError(f"messages[{i}] has no known role")
        out.append({"role": role, "content": _text(content)})
    if require_assistant and not any(t["role"] == "assistant" for t in out):
        raise FormatError("messages has no assistant turn")
    return out


def _prompt_messages(prompt: Any, system_prompt: str | None) -> list[dict[str, str]]:
    """A prompt as turns: a turn list (or its JSON) is kept, anything else is one user turn."""
    messages = None
    if isinstance(prompt, list) or (isinstance(prompt, str) and prompt.lstrip().startswith("[{")):
        try:
            messages = normalise_messages(prompt, require_assistant=False)
        except FormatError:
            messages = None
    if messages is None:
        messages = [{"role": "user", "content": _text(prompt)}]
    if system_prompt and not any(m["role"] == "system" for m in messages):
        messages = [{"role": "system", "content": system_prompt}] + messages
    return messages


def _answer_text(value: Any) -> str:
    """chosen / rejected / completion: a string, or a turn list whose assistant content is used."""
    if isinstance(value, list) and value and isinstance(value[0], dict):
        turns = [t for t in value if ROLE_ALIASES.get(str(t.get("role", t.get("from", ""))).lower()) == "assistant"]
        return _text((turns or value)[-1].get("content", (turns or value)[-1].get("value")))
    return _text(value)


def to_messages(row: dict[str, Any], fmt: str, system_prompt: str | None = None) -> list[dict[str, str]]:
    """A mapped SFT row (chat, instruction, completion) as a conversation."""
    if fmt == "chat":
        messages = normalise_messages(row["messages"])
    elif fmt == "instruction":
        user = _text(row["instruction"]).strip()
        extra = _text(row.get("input")).strip()
        if extra:
            user = f"{user}\n\n{extra}"
        messages = [{"role": "user", "content": user}, {"role": "assistant", "content": _text(row["output"])}]
    elif fmt == "completion":
        messages = _prompt_messages(row["prompt"], None) + [{"role": "assistant", "content": _answer_text(row["completion"])}]
    elif fmt == "prompt_answer":
        if "answer" not in row:
            raise FormatError("prompt_answer rows need an answer to be trained on as SFT")
        messages = _prompt_messages(row["prompt"], None) + [{"role": "assistant", "content": _text(row["answer"])}]
    else:
        raise FormatError(f"format {fmt!r} cannot be turned into a conversation")
    if system_prompt and not any(m["role"] == "system" for m in messages):
        messages = [{"role": "system", "content": system_prompt}] + messages
    return messages


def to_preference(row: dict[str, Any], system_prompt: str | None = None) -> dict[str, Any]:
    """TRL's conversational preference row: prompt turns, chosen / rejected as one assistant turn each."""
    return {"prompt": _prompt_messages(row["prompt"], system_prompt),
            "chosen": [{"role": "assistant", "content": _answer_text(row["chosen"])}],
            "rejected": [{"role": "assistant", "content": _answer_text(row["rejected"])}]}


def parse_label(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value > 0
    text = str(value).strip().lower()
    if text in ("true", "yes", "1", "good", "desirable", "up", "thumbs_up", "+", "positive"):
        return True
    if text in ("false", "no", "0", "bad", "undesirable", "down", "thumbs_down", "-", "negative"):
        return False
    raise FormatError(f"label {value!r} is not a boolean")


def to_kto(row: dict[str, Any], system_prompt: str | None = None) -> dict[str, Any]:
    return {"prompt": _prompt_messages(row["prompt"], system_prompt),
            "completion": [{"role": "assistant", "content": _answer_text(row["completion"])}],
            "label": parse_label(row["label"])}


def to_prompt_answer(row: dict[str, Any], system_prompt: str | None = None) -> dict[str, Any]:
    """GRPO row: conversational prompt plus the reference answer (empty string when absent)."""
    return {"prompt": _prompt_messages(row["prompt"], system_prompt), "answer": _text(row.get("answer", ""))}


def to_text(row: dict[str, Any], fmt: str) -> str:
    """Plain text of any row (CPT / pretraining take `text`; other formats are flattened for distillation)."""
    if fmt == "text":
        return _text(row["text"])
    messages = to_messages(row, fmt)
    return "\n\n".join(m["content"] for m in messages)


def convert_rows(rows: Iterable[dict[str, Any]], fmt: str, mapping: dict[str, str] | None, target: str,
                 system_prompt: str | None = None, source: str = "dataset") -> list[dict[str, Any]]:
    """Mapped rows converted for a trainer. target: messages | preference | kto | prompt_answer | text."""
    out: list[dict[str, Any]] = []
    for index, row in enumerate(rows):
        try:
            mapped = apply_mapping(row, fmt, mapping)
            if target == "messages":
                out.append({"messages": to_messages(mapped, fmt, system_prompt)})
            elif target == "preference":
                out.append(to_preference(mapped, system_prompt))
            elif target == "kto":
                out.append(to_kto(mapped, system_prompt))
            elif target == "prompt_answer":
                out.append(to_prompt_answer(mapped, system_prompt))
            elif target == "text":
                text = to_text(mapped, fmt)
                if text.strip():
                    out.append({"text": text})
            else:
                raise FormatError(f"unknown target {target!r}")
        except FormatError as exc:
            raise FormatError(f"{source} row {index + 1}: {exc}") from None
    return out


TARGET_FOR_METHOD = {"sft": "messages", "cpt": "text", "pretrain": "text", "dpo": "preference", "orpo": "preference",
                     "simpo": "preference", "kto": "kto", "grpo": "prompt_answer"}


def target_for(method: str, fmt: str, distill_mode: str = "data") -> str:
    if method == "distill":
        return "text" if fmt == "text" else "messages"
    return TARGET_FOR_METHOD[method]


# ---------------------------------------------------------------------------------------------------------- guessing

_SYNONYMS: dict[str, tuple[str, ...]] = {
    "messages": ("messages", "conversations", "conversation", "dialog", "dialogue", "chat", "turns"),
    "instruction": ("instruction", "instructions", "query"),
    "input": ("input", "context"),
    "output": ("output", "response", "answer", "target", "output_text"),
    "prompt": ("prompt", "question", "problem", "input", "query", "instruction"),
    "completion": ("completion", "response", "output", "answer"),
    "chosen": ("chosen", "chosen_response", "preferred", "positive"),
    "rejected": ("rejected", "rejected_response", "dispreferred", "negative"),
    "label": ("label", "labels", "is_good", "desirable", "thumbs_up"),
    "answer": ("answer", "solution", "final_answer", "target", "ground_truth", "output"),
    "text": ("text", "content", "body", "document", "raw", "markdown", "code"),
}


def _find(columns: list[str], field: str, taken: set[str] = frozenset()) -> str | None:
    lower = {c.lower(): c for c in columns}
    for name in _SYNONYMS.get(field, (field,)):
        if name in lower and lower[name] not in taken:
            return lower[name]
    return None


def guess_format(columns: list[str], rows: list[dict[str, Any]] | None = None) -> tuple[str | None, dict[str, str]]:
    """The likely format and a mapping {field: column} (only entries whose column differs from the field name)."""
    rows = rows or []

    def pick(fmt: str, fields: dict[str, str]) -> tuple[str, dict[str, str]]:
        return fmt, {f: c for f, c in fields.items() if c != f}

    msgs = _find(columns, "messages")
    if msgs:
        return pick("chat", {"messages": msgs})
    chosen, rejected = _find(columns, "chosen"), _find(columns, "rejected")
    prompt = _find(columns, "prompt")
    if chosen and rejected and prompt:
        return pick("preference", {"prompt": prompt, "chosen": chosen, "rejected": rejected})
    label = _find(columns, "label")
    if label and prompt:
        completion = _find(columns, "completion", {prompt, label})
        values = [r.get(label) for r in rows[:20] if r.get(label) is not None]
        boolish = all(_is_boolish(v) for v in values) if values else True
        if completion and boolish:
            return pick("kto", {"prompt": prompt, "completion": completion, "label": label})
    instruction = _find(columns, "instruction")
    if instruction:
        output = _find(columns, "output", {instruction})
        if output:
            fields = {"instruction": instruction, "output": output}
            inp = _find(columns, "input", {instruction, output})
            if inp:
                fields["input"] = inp
            return pick("instruction", fields)
    if prompt:
        completion = _find(columns, "completion", {prompt})
        if completion and completion.lower() in ("completion", "response", "output"):
            return pick("completion", {"prompt": prompt, "completion": completion})
        answer = _find(columns, "answer", {prompt})
        if answer:
            return pick("prompt_answer", {"prompt": prompt, "answer": answer})
        if completion:
            return pick("completion", {"prompt": prompt, "completion": completion})
        if not _find(columns, "text", {prompt}):
            return pick("prompt_answer", {"prompt": prompt})
    text = _find(columns, "text")
    if text:
        return pick("text", {"text": text})
    strings = [c for c in columns if rows and all(isinstance(r.get(c), str) for r in rows[:20] if c in r)]
    if len(strings) == 1:
        return pick("text", {"text": strings[0]})
    return None, {}


def _is_boolish(value: Any) -> bool:
    try:
        parse_label(value)
        return True
    except FormatError:
        return False


# ---------------------------------------------------------------------------------------------------------- text

def split_text(text: str, max_chars: int = 2000) -> list[str]:
    """Paragraphs (split on blank lines) merged up to ~max_chars; longer paragraphs cut at whitespace."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    chunks: list[str] = []
    current = ""
    for para in paragraphs:
        pieces = [para] if len(para) <= max_chars else _cut(para, max_chars)
        for piece in pieces:
            if current and len(current) + 2 + len(piece) > max_chars:
                chunks.append(current)
                current = piece
            else:
                current = f"{current}\n\n{piece}" if current else piece
    if current:
        chunks.append(current)
    return chunks


def _cut(text: str, max_chars: int) -> list[str]:
    out = []
    while len(text) > max_chars:
        cut = text.rfind(" ", 0, max_chars)
        if cut < max_chars // 2:
            cut = text.rfind("\n", 0, max_chars)
        if cut < max_chars // 2:
            cut = max_chars
        out.append(text[:cut].strip())
        text = text[cut:].strip()
    if text:
        out.append(text)
    return out
