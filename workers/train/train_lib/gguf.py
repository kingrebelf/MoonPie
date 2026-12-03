"""GGUF export with llama.cpp: convert_hf_to_gguf.py (f16) and llama-quantize per quant. Command building is pure.

Locations (manifest spawn.env):
  MOONPIE_LLAMACPP_DIR     llama.cpp checkout (convert_hf_to_gguf.py, its gguf-py and conversion/ package)
  MOONPIE_LLAMA_QUANTIZE   the llama-quantize binary; when unset or missing: <dir>/build/bin/llama-quantize, any
                           <dir>/build*/bin/llama-quantize, then PATH
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable

GGUF_QUANTS = ("q4_k_m", "q5_k_m", "q6_k", "q8_0", "f16", "iq4_xs", "q3_k_m")
QUANT_TYPE = {"q4_k_m": "Q4_K_M", "q5_k_m": "Q5_K_M", "q6_k": "Q6_K", "q8_0": "Q8_0", "f16": "F16",
              "iq4_xs": "IQ4_XS", "q3_k_m": "Q3_K_M"}


class ToolMissing(RuntimeError):
    pass


def llamacpp_dir(env: dict[str, str] | None = None) -> Path:
    env = os.environ if env is None else env
    value = env.get("MOONPIE_LLAMACPP_DIR", "")
    if not value:
        raise ToolMissing("MOONPIE_LLAMACPP_DIR is not set (the llama.cpp checkout used for GGUF export)")
    path = Path(value).expanduser()
    if not (path / "convert_hf_to_gguf.py").is_file():
        raise ToolMissing(f"convert_hf_to_gguf.py not found in MOONPIE_LLAMACPP_DIR ({path})")
    return path


def find_quantize(env: dict[str, str] | None = None) -> Path:
    env = os.environ if env is None else env
    candidates: list[Path] = []
    if env.get("MOONPIE_LLAMA_QUANTIZE"):
        candidates.append(Path(env["MOONPIE_LLAMA_QUANTIZE"]).expanduser())
    if env.get("MOONPIE_LLAMACPP_DIR"):
        root = Path(env["MOONPIE_LLAMACPP_DIR"]).expanduser()
        candidates.append(root / "build" / "bin" / "llama-quantize")
        candidates.extend(sorted(root.glob("build*/bin/llama-quantize")))
    found = shutil.which("llama-quantize")
    if found:
        candidates.append(Path(found))
    for path in candidates:
        if path.is_file() and os.access(path, os.X_OK):
            return path
    raise ToolMissing("llama-quantize not found (set MOONPIE_LLAMA_QUANTIZE or build it in MOONPIE_LLAMACPP_DIR: "
                      "cmake --build build --target llama-quantize)")


def gguf_name(stem: str, quant: str) -> str:
    return f"{stem}-{quant}.gguf"


def convert_command(llama_dir: Path, model_dir: Path, outfile: Path, python: str | None = None) -> list[str]:
    return [python or sys.executable, str(llama_dir / "convert_hf_to_gguf.py"), str(model_dir),
            "--outfile", str(outfile), "--outtype", "f16"]


def quantize_command(binary: Path, f16_file: Path, outfile: Path, quant: str, threads: int | None = None) -> list[str]:
    if quant not in QUANT_TYPE:
        raise ValueError(f"unknown GGUF quant {quant!r}")
    cmd = [str(binary), str(f16_file), str(outfile), QUANT_TYPE[quant]]
    if threads:
        cmd.append(str(int(threads)))
    return cmd


def plan(quants: list[str], stem: str = "model") -> dict[str, Any]:
    """What a GGUF export writes: the f16 conversion (kept only when asked for) and one quantize per other quant."""
    quants = list(dict.fromkeys(quants))
    for q in quants:
        if q not in QUANT_TYPE:
            raise ValueError(f"unknown GGUF quant {q!r}")
    return {"f16": gguf_name(stem, "f16"), "keep_f16": "f16" in quants,
            "quantize": [(q, gguf_name(stem, q)) for q in quants if q != "f16"]}


def run_tool(cmd: list[str], env: dict[str, str], log: Callable[[str], None], cancelled: Callable[[], bool],
             cwd: str | None = None, timeout: float = 6 * 3600) -> None:
    """Run a helper, stream its output to `log`, kill its process group on cancellation."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, cwd=cwd,
                            start_new_session=True, text=True, errors="replace")
    tail: list[str] = []
    start = time.monotonic()
    import selectors
    sel = selectors.DefaultSelector()
    assert proc.stdout is not None
    sel.register(proc.stdout, selectors.EVENT_READ)
    try:
        while True:
            if cancelled():
                _kill(proc)
                raise InterruptedError("cancelled")
            if time.monotonic() - start > timeout:
                _kill(proc)
                raise TimeoutError(f"{Path(cmd[1] if cmd[0].endswith('python') else cmd[0]).name} took longer than {timeout:.0f} s")
            events = sel.select(timeout=0.5)
            if events:
                line = proc.stdout.readline()
                if line == "":
                    if proc.poll() is not None:
                        break
                    continue
                line = line.rstrip()
                if line:
                    tail = (tail + [line])[-30:]
                    log(line)
            elif proc.poll() is not None:
                rest = proc.stdout.read()
                for line in (rest or "").splitlines():
                    tail = (tail + [line])[-30:]
                    log(line)
                break
        code = proc.wait()
    finally:
        sel.close()
    if code != 0:
        raise RuntimeError(f"{Path(cmd[0]).name} exited with {code}: " + " | ".join(tail[-6:]))


def _kill(proc: subprocess.Popen) -> None:
    import signal
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(10)
    except Exception:  # noqa: BLE001
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:  # noqa: BLE001
            pass
