"""Named path roots in worker manifests (`${MOONPIE_RUNTIME}/envs/sfx`, ...).

The server resolves them (apps/server/src/pool/worker-paths.ts: config `pool.paths`, environment, the gitignored
`workers/paths.local.json`, defaults under MOONPIE_HOME) and passes the result to every worker in its environment.
This module gives a worker started by hand (`--self-check`, workers/dev/run_job.py) the same answer: environment,
then `workers/paths.local.json`, then the defaults below. Keep the table identical to the TypeScript one; a server
test compares them.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

DEFAULTS: dict[str, str] = {
    "MOONPIE_RUNTIME": "${MOONPIE_HOME}/runtime",
    "MOONPIE_HF_HOME": "${MOONPIE_HOME}/models/hf",
    "MOONPIE_TORCH_HOME": "${HOME}/.cache/torch",
    "MOONPIE_VIDEO_SOURCE": "${MOONPIE_RUNTIME}/models/video-source",
    "MOONPIE_IMAGE_TORCH_SITE": "${MOONPIE_RUNTIME}/envs/flux2-api/lib/python3.14/site-packages",
    "MOONPIE_ZIMAGE_MODEL": "${MOONPIE_HF_HOME}/hub/models--Tongyi-MAI--Z-Image-Turbo/snapshots/f332072aa78be7aecdf3ee76d5c247082da564a6",
    "MOONPIE_UPSCALE_MODELS": "${MOONPIE_RUNTIME}/models/upscale",
    "MOONPIE_VOICE_ENVS": "${MOONPIE_RUNTIME}/envs",
    "MOONPIE_VOICE_MODELS": "${MOONPIE_RUNTIME}/models/voice",
    "MOONPIE_MUSIC_ENVS": "${MOONPIE_RUNTIME}/envs",
    "MOONPIE_MUSIC_MODELS": "${MOONPIE_RUNTIME}/models/music",
    "MOONPIE_TRAIN_ENVS": "${MOONPIE_RUNTIME}/envs",
    "MOONPIE_TRAIN_MODELS": "${MOONPIE_RUNTIME}/models/train",
    "MOONPIE_AVATAR_ENVS": "${MOONPIE_RUNTIME}/envs",
    "MOONPIE_AVATAR_MODELS": "${MOONPIE_RUNTIME}/models/avatar-studio",
    "MOONPIE_AVATAR_SRC": "${MOONPIE_RUNTIME}/src",
    "MOONPIE_OPENJEV_HOME": "${MOONPIE_RUNTIME}/src/openjev",
    "MOONPIE_OPENJEV_HF_HOME": "${MOONPIE_HF_HOME}",
}

WORKERS_DIR = Path(__file__).resolve().parents[2]
_PLACEHOLDER = re.compile(r"\$\{([A-Z][A-Z0-9_]*)\}")


def read_overlay(workers_dir: Path = WORKERS_DIR) -> dict[str, str]:
    path = workers_dir / "paths.local.json"
    if not path.is_file():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    return {k: v for k, v in data.items() if isinstance(v, str) and v} if isinstance(data, dict) else {}


def resolve_roots(env: dict[str, str] | None = None, overlay: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ) if env is None else env
    overlay = read_overlay() if overlay is None else overlay
    raw = {name: env.get(name) or overlay.get(name) or default for name, default in DEFAULTS.items()}
    base = {"MOONPIE_HOME": env.get("MOONPIE_HOME") or str(Path.home() / "moonpie-data"), "HOME": env.get("HOME") or str(Path.home())}
    done: dict[str, str] = {}

    def resolve(name: str, depth: int) -> str:
        if name in base:
            return base[name]
        if name in done:
            return done[name]
        if name not in raw or depth > 8:
            return "${%s}" % name
        out = _PLACEHOLDER.sub(lambda m: resolve(m.group(1), depth + 1) if (m.group(1) in raw or m.group(1) in base) else m.group(0), raw[name]).rstrip("/")
        done[name] = out
        return out

    for name in DEFAULTS:
        resolve(name, 0)
    return done


def expand_manifest(value: Any, roots: dict[str, str] | None = None) -> Any:
    """Replace the known roots in every string of a manifest. Other placeholders (`${ENV}`, `${REPO}`) stay."""
    roots = resolve_roots() if roots is None else roots
    if isinstance(value, str):
        return _PLACEHOLDER.sub(lambda m: roots.get(m.group(1), m.group(0)), value)
    if isinstance(value, list):
        return [expand_manifest(v, roots) for v in value]
    if isinstance(value, dict):
        return {k: expand_manifest(v, roots) for k, v in value.items()}
    return value
