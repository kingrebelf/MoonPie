"""ffmpeg on user data: sniffing by first bytes, the input guard, the child environment, and the read roots of path
inputs. No GPU, no model.

Run: workers/.venv/bin/python -m pytest workers/common/tests/test_media_guard.py
"""
from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "common"))

from moonpie_worker import SpecError  # noqa: E402
from moonpie_worker.context import Job, JobContext, read_roots_from_env  # noqa: E402
from moonpie_worker.media import (INPUT_GUARD, child_env, file_input_format, guard, input_format,  # noqa: E402
                                  is_mp3, sniff)

MPD = (b'<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" '
       b'mediaPresentationDuration="PT1S" minBufferTime="PT1S" '
       b'profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period><AdaptationSet mimeType="audio/mp4">'
       b'<Representation id="1" bandwidth="1000"><BaseURL>http://127.0.0.1:9/probe.mp4</BaseURL>'
       b'</Representation></AdaptationSet></Period></MPD>\n')
ID3_EMPTY = b"ID3\x04\x00\x00\x00\x00\x00\x00"
# MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, no padding: 417-byte frames.
FRAME = b"\xff\xfb\x90\x00" + b"\x00" * 413


def test_sniff_refuses_playlists_and_text():
    assert sniff(MPD) is None
    assert sniff(ID3_EMPTY + MPD) is None
    assert sniff(b"#EXTM3U\n#EXT-X-VERSION:3\nhttp://127.0.0.1/a.ts\n") is None
    assert input_format(MPD) is None and input_format(ID3_EMPTY + MPD) is None


def test_mp3_needs_an_mpeg_frame_after_the_tag():
    assert is_mp3(FRAME * 3)
    assert is_mp3(ID3_EMPTY + FRAME * 3)
    assert not is_mp3(ID3_EMPTY + MPD)
    assert not is_mp3(ID3_EMPTY + b"\x00" * 8 + b"\xff\xfb\xf0\x00")   # no valid frame header after the tag
    assert input_format(ID3_EMPTY + FRAME * 2) == ["-f", "mp3"]


def test_sniff_known_types():
    assert sniff(b"RIFF\x00\x00\x00\x00WAVEfmt ") == ("audio", "wav")
    assert sniff(b"fLaC" + b"\x00" * 12) == ("audio", "flac")
    assert sniff(b"\x00\x00\x00\x18ftypM4A \x00\x00") == ("audio", "mov")
    assert sniff(b"\x1a\x45\xdf\xa3" + b"\x00" * 12) == ("video", "matroska")
    assert sniff(b"\x89PNG\r\n\x1a\n" + b"\x00" * 8) == ("image", "png_pipe")
    assert input_format(b"\x89PNG\r\n\x1a\n" + b"\x00" * 8) is None   # audio or video only by default


def test_guard_goes_before_every_input():
    cmd = guard(["ffmpeg", "-y", "-f", "wav", "-i", "a.wav", "-i", "pipe:0", "out.wav"])
    assert cmd == ["ffmpeg", "-y", "-f", "wav", *INPUT_GUARD, "-i", "a.wav", *INPUT_GUARD, "-i", "pipe:0", "out.wav"]
    probe = guard(["ffprobe", "-v", "error", "-of", "json", "x.mp4"])
    assert probe[-1] == "x.mp4" and probe[-1 - len(INPUT_GUARD):-1] == INPUT_GUARD
    assert "dash" not in INPUT_GUARD[3].split(",") and "hls" not in INPUT_GUARD[3].split(",")


def test_child_env_drops_the_worker_token(monkeypatch):
    monkeypatch.setenv("MOONPIE_WORKER_TOKEN", "x" * 32)
    monkeypatch.setenv("SOMETHING_ELSE", "1")
    env = child_env()
    assert "MOONPIE_WORKER_TOKEN" not in env and env["SOMETHING_ELSE"] == "1"


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
@pytest.mark.parametrize("payload", [MPD, ID3_EMPTY + MPD])
def test_guarded_ffmpeg_does_not_open_the_playlist(tmp_path, payload):
    src = tmp_path / "x.upload"
    src.write_bytes(payload)
    r = subprocess.run(guard(["ffmpeg", "-v", "debug", "-nostdin", "-i", str(src), "-f", "null", "-"]),
                       capture_output=True, text=True, timeout=30)
    assert r.returncode != 0
    assert "DASH request" not in r.stderr and "127.0.0.1" not in r.stderr.split("Input #")[0].replace(str(src), "")


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_guarded_ffmpeg_still_reads_real_audio(tmp_path):
    wav = tmp_path / "t.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=0.5", str(wav)], check=True, timeout=30)
    demuxer = file_input_format(wav)
    assert demuxer == ["-f", "wav"]
    r = subprocess.run(guard(["ffmpeg", "-v", "error", "-nostdin", *demuxer, "-i", str(wav), "-f", "null", "-"]),
                       capture_output=True, timeout=30)
    assert r.returncode == 0


# ---- read roots of path inputs -------------------------------------------------------------------------------------

def _ctx(tmp_path):
    job = Job(id="j1", op="x", spec={}, output_dir=tmp_path / "home" / "outputs" / "job", input_dir=None)
    return JobContext(job, lambda _e: None, read_roots_from_env())


def test_read_roots_are_outputs_and_models_not_the_whole_home(tmp_path, monkeypatch):
    home = tmp_path / "home"
    for sub in ("outputs/job", "outputs/avatar/voices", "models", "secrets", "db", "projects/p", "state"):
        (home / sub).mkdir(parents=True)
    for name in ("outputs/avatar/voices/v1.wav", "models/m.bin", "secrets/hf-token", "db/moonpie.sqlite",
                 "projects/p/a.txt", "state/x.json", "config.json"):
        (home / name).write_text("x")
    monkeypatch.setenv("MOONPIE_HOME", str(home))
    monkeypatch.delenv("MOONPIE_WORKER_READ_ROOTS", raising=False)
    ctx = _ctx(tmp_path)
    assert ctx.resolve_input(str(home / "outputs/avatar/voices/v1.wav")).name == "v1.wav"
    assert ctx.resolve_input(str(home / "models/m.bin")).name == "m.bin"
    for name in ("secrets/hf-token", "db/moonpie.sqlite", "projects/p/a.txt", "state/x.json", "config.json"):
        with pytest.raises(SpecError):
            ctx.resolve_input(str(home / name))


def test_denied_dirs_stay_denied_under_an_extra_read_root(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / "secrets").mkdir(parents=True)
    (home / "secrets" / "hf-token").write_text("x")
    (home / "outputs" / "job").mkdir(parents=True)
    monkeypatch.setenv("MOONPIE_HOME", str(home))
    monkeypatch.setenv("MOONPIE_WORKER_READ_ROOTS", str(home))
    with pytest.raises(SpecError):
        _ctx(tmp_path).resolve_input(str(home / "secrets" / "hf-token"))


# ---- cutout: trust_remote_code only at the pinned commit ------------------------------------------------------------

def _cutout():
    spec = importlib.util.spec_from_file_location("cutout_worker_under_test", ROOT / "cutout" / "worker.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_cutout_loads_the_manifest_revision(monkeypatch):
    monkeypatch.delenv("CUTOUT_MODEL_REVISION", raising=False)
    manifest = json.loads((ROOT / "cutout" / "manifest.json").read_text())
    cutout = _cutout()
    revision = cutout.pinned_revision(manifest, "ZhengPeng7/BiRefNet")
    assert revision == manifest["downloads"][0]["revision"] and len(revision) == 40
    assert manifest["spawn"]["env"]["HF_HUB_OFFLINE"] == "1"
    with pytest.raises(Exception):
        cutout.pinned_revision(manifest, "someone/else")
    monkeypatch.setenv("CUTOUT_MODEL_REVISION", "main")
    with pytest.raises(Exception):
        cutout.pinned_revision(manifest, "ZhengPeng7/BiRefNet")


# ---- the avatar-video worker's own ffmpeg helpers (av_lib.media) ------------------------------------------------------

def _av_media():
    path = str(ROOT / "avatar-video")
    if path not in sys.path:
        sys.path.insert(0, path)
    import av_lib.media as AV
    return AV


def _guarded_inputs(cmd: list[str]) -> None:
    """Every `-i` has the whitelists and a demuxer (`-f`) among its own options."""
    since = 1
    for index, arg in enumerate(cmd):
        if arg == "-i":
            own = cmd[since:index]
            assert "-protocol_whitelist" in own and "-format_whitelist" in own, cmd
            assert "-f" in own, cmd
            since = index + 2


def test_av_media_guards_every_ffmpeg_it_starts(tmp_path, monkeypatch):
    AV = _av_media()
    monkeypatch.setenv("MOONPIE_WORKER_TOKEN", "x" * 32)
    clip, wav, png = tmp_path / "c.mp4", tmp_path / "a.wav", tmp_path / "p.png"
    clip.write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64)
    wav.write_bytes(b"RIFF\x00\x00\x00\x00WAVEfmt " + b"\x00" * 64)
    png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 64)
    seen: list[tuple[list[str], dict]] = []

    class FakeProc:
        returncode = 0
        stdin = stderr = None

        def __init__(self, args, **kw):
            seen.append((list(args), kw.get("env") or {}))

        def communicate(self, timeout=None):
            return '{"streams": [], "format": {"duration": "1"}}', ""

    def fake_run(args, **kw):
        seen.append((list(args), kw.get("env") or {}))
        return subprocess.CompletedProcess(args, 0, b"", b"")

    monkeypatch.setattr(AV.subprocess, "Popen", FakeProc)
    monkeypatch.setattr(AV.subprocess, "run", fake_run)
    AV.probe(clip)
    AV.mean_volume(wav)
    AV.silences(wav)
    AV.normalize_clip(clip, tmp_path / "n.mp4")
    AV.extract_audio(clip, tmp_path / "x.wav", 16000, 0.5, 1.0)
    AV.mux(clip, wav, tmp_path / "m.mp4")
    AV.poster(clip, tmp_path / "p.jpg")
    AV.run_bytes([AV.FFMPEG, "-v", "error", "-nostdin", "-i", str(wav), "-f", "f32le", "-"])
    AV.concat([clip, clip], tmp_path / "j.mp4")
    AV.FrameWriter(tmp_path / "w.mp4", 64, 64, audio=wav)
    AV.run([AV.FFMPEG, "-y", "-i", str(png), str(tmp_path / "q.jpg")])
    assert len(seen) == 11
    for cmd, env in seen:
        assert "MOONPIE_WORKER_TOKEN" not in env, cmd
        if Path(cmd[0]).name.startswith("ffprobe"):
            assert cmd[-1] == str(clip) and "-protocol_whitelist" in cmd and cmd[cmd.index("-f") + 1] == "mov"
        else:
            _guarded_inputs(cmd)
    concat = next(cmd for cmd, _ in seen if "concat" in cmd)
    assert concat[concat.index("-format_whitelist") + 1].split(",")[0] == "concat"
    # The other commands never allow the concat, dash or hls demuxers.
    for cmd, _ in seen:
        if cmd is not concat:
            for index, arg in enumerate(cmd):
                if arg == "-format_whitelist":
                    assert not {"concat", "dash", "hls"} & set(cmd[index + 1].split(","))


@pytest.mark.parametrize("payload", [ID3_EMPTY + MPD, b"v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=x\r\nc=IN IP4 127.0.0.1\r\nm=audio 9 RTP/AVP 0\r\n"])
def test_av_media_refuses_what_is_not_media_before_running_anything(tmp_path, monkeypatch, payload):
    AV = _av_media()
    src = tmp_path / "x.mp4"
    src.write_bytes(payload)
    monkeypatch.setattr(AV.subprocess, "Popen", lambda *a, **k: pytest.fail("ffprobe must not run"))
    with pytest.raises(AV.MediaError):
        AV.probe(src)


@pytest.mark.skipif(shutil.which("ffprobe") is None, reason="ffprobe not installed")
def test_av_media_probe_reads_an_mpd_behind_a_matroska_magic_as_matroska(tmp_path):
    AV = _av_media()
    src = tmp_path / "x.mkv"
    src.write_bytes(b"\x1a\x45\xdf\xa3" + MPD)
    with pytest.raises(AV.MediaError):
        AV.probe(src)


@pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="ffmpeg not installed")
def test_av_media_guarded_commands_still_work_on_real_files(tmp_path):
    AV = _av_media()
    clip = tmp_path / "c.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=1:s=64x64:r=25", "-f", "lavfi", "-i", "sine=d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(clip)], check=True, timeout=60)
    info = AV.probe(clip)
    assert info["has_video"] and info["has_audio"] and info["width"] == 64
    AV.extract_audio(clip, tmp_path / "a.wav", 16000)
    assert AV.audio_seconds(tmp_path / "a.wav") > 0.5
    AV.poster(clip, tmp_path / "p.jpg")
    AV.mux(clip, tmp_path / "a.wav", tmp_path / "m.mp4")
    AV.concat([clip, tmp_path / "m.mp4"], tmp_path / "j.mp4")
    assert AV.probe(tmp_path / "j.mp4")["duration"] > 1.5
