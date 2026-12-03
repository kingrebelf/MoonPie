"""Reading datasets into the normalised data.jsonl (one JSON object per line): uploads (parquet, csv, json, jsonl, txt,
md, zip of txt/md) and Hugging Face Hub imports. CPU only; pyarrow / datasets are imported where needed."""
from __future__ import annotations

import base64
import csv
import datetime as _dt
import decimal
import io
import json
import math
import zipfile
from pathlib import Path
from typing import Any, Callable, Iterator

from .formats import guess_format, split_text

MAX_ROWS = 5_000_000
ZIP_MAX_MEMBERS = 100_000
ZIP_MAX_BYTES = 4 * 1024 ** 3          # total uncompressed text read from one zip
ZIP_MAX_RATIO = 200                     # uncompressed / compressed per member (zip bomb guard)
TEXT_EXT = (".txt", ".md", ".markdown", ".text", ".rst")
PREVIEW_ROWS = 5
PREVIEW_CHARS = 2000


class DataError(ValueError):
    pass


def jsonable(value: Any, depth: int = 0) -> Any:
    """A JSON-safe copy (numpy / pandas / arrow scalars, bytes, dates); unknown objects become None."""
    if depth > 32:
        return None
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, decimal.Decimal):
        return float(value)
    if isinstance(value, (_dt.datetime, _dt.date, _dt.time)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError:
            return "base64:" + base64.b64encode(raw[:4096]).decode("ascii")
    if isinstance(value, dict):
        return {str(k): jsonable(v, depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [jsonable(v, depth + 1) for v in value]
    tolist = getattr(value, "tolist", None)  # numpy arrays and scalars
    if callable(tolist):
        try:
            return jsonable(tolist(), depth + 1)
        except Exception:  # noqa: BLE001
            return None
    item = getattr(value, "item", None)
    if callable(item):
        try:
            return jsonable(item(), depth + 1)
        except Exception:  # noqa: BLE001
            return None
    if hasattr(value, "isoformat"):
        try:
            return value.isoformat()
        except Exception:  # noqa: BLE001
            return None
    return None


def _clip(value: Any) -> Any:
    if isinstance(value, str) and len(value) > PREVIEW_CHARS:
        return value[:PREVIEW_CHARS] + "…"
    if isinstance(value, list):
        return [_clip(v) for v in value[:50]]
    if isinstance(value, dict):
        return {k: _clip(v) for k, v in value.items()}
    return value


class JsonlWriter:
    """Writes rows to data.jsonl and keeps the summary (rows, columns in first-seen order, preview, characters)."""

    def __init__(self, path: Path, max_rows: int = MAX_ROWS):
        self.path = Path(path)
        self.tmp = self.path.with_suffix(".jsonl.part")
        self.fh = open(self.tmp, "w", encoding="utf-8")
        self.rows = 0
        self.columns: list[str] = []
        self._seen: set[str] = set()
        self.preview: list[dict[str, Any]] = []
        self.sample: list[dict[str, Any]] = []
        self.chars = 0
        self.max_rows = max_rows
        self.dropped_columns: set[str] = set()

    @property
    def full(self) -> bool:
        return self.rows >= self.max_rows

    def add(self, row: dict[str, Any]) -> bool:
        if self.full:
            return False
        clean = {}
        for key, value in row.items():
            v = jsonable(value)
            if v is None and value is not None and not isinstance(value, float):  # NaN is a null, not a drop
                self.dropped_columns.add(str(key))
                continue
            clean[str(key)] = v
        if not clean:
            return True
        line = json.dumps(clean, ensure_ascii=False)
        self.fh.write(line + "\n")
        self.rows += 1
        self.chars += len(line)
        for key in clean:
            if key not in self._seen:
                self._seen.add(key)
                self.columns.append(key)
        if len(self.preview) < PREVIEW_ROWS:
            self.preview.append(_clip(clean))
        if len(self.sample) < 50:
            self.sample.append(clean)
        return True

    def finish(self) -> dict[str, Any]:
        self.fh.close()
        self.tmp.replace(self.path)
        fmt, mapping = guess_format(self.columns, self.sample)
        return {"rows": self.rows, "columns": self.columns, "preview": self.preview,
                "bytes": self.path.stat().st_size, "tokens_est": self.chars // 4,
                "format_guess": fmt, "mapping_guess": mapping,
                "dropped_columns": sorted(self.dropped_columns), "truncated": self.full}

    def abort(self) -> None:
        try:
            self.fh.close()
            self.tmp.unlink(missing_ok=True)
        except OSError:
            pass


def sniff_kind(path: Path) -> str:
    """parquet | zip | csv | tsv | json | jsonl | text, from the first bytes and the extension."""
    with open(path, "rb") as fh:
        head = fh.read(8)
    name = path.name.lower()
    if head[:4] == b"PAR1":
        return "parquet"
    if head[:4] == b"PK\x03\x04" or head[:4] == b"PK\x05\x06":
        return "zip"
    for ext, kind in ((".jsonl", "jsonl"), (".ndjson", "jsonl"), (".json", "json"), (".csv", "csv"), (".tsv", "tsv")):
        if name.endswith(ext):
            return kind
    if name.endswith(TEXT_EXT):
        return "text"
    if name.endswith(".parquet"):
        raise DataError("the file is not a parquet file")
    stripped = head.lstrip()
    if stripped[:1] in (b"{", b"["):
        return "jsonl" if stripped[:1] == b"{" else "json"
    return "text"


def iter_parquet(path: Path) -> Iterator[dict[str, Any]]:
    import pyarrow.parquet as pq
    pf = pq.ParquetFile(path)
    for batch in pf.iter_batches(batch_size=2048):
        yield from batch.to_pylist()


def iter_csv(path: Path, delimiter: str = ",") -> Iterator[dict[str, Any]]:
    csv.field_size_limit(64 * 1024 * 1024)
    with open(path, newline="", encoding="utf-8-sig", errors="replace") as fh:
        reader = csv.DictReader(fh, delimiter=delimiter)
        if not reader.fieldnames:
            raise DataError("the CSV file has no header row")
        for row in reader:
            yield {k: v for k, v in row.items() if k is not None}


def _rows_from_json(data: Any) -> list[Any]:
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("data", "rows", "train", "examples", "items", "records"):
            if isinstance(data.get(key), list):
                return data[key]
        lists = [v for v in data.values() if isinstance(v, list) and v and isinstance(v[0], dict)]
        if len(lists) == 1:
            return lists[0]
        # column-oriented {"col": [..], "col2": [..]}
        cols = {k: v for k, v in data.items() if isinstance(v, list)}
        if cols and len(cols) == len(data) and len({len(v) for v in cols.values()}) == 1:
            n = len(next(iter(cols.values())))
            return [{k: v[i] for k, v in cols.items()} for i in range(n)]
        return [data]
    raise DataError("the JSON file holds neither a list of rows nor an object")


def _as_row(item: Any) -> dict[str, Any] | None:
    if isinstance(item, dict):
        return item
    if isinstance(item, str):
        return {"text": item} if item.strip() else None
    if isinstance(item, list) and item and all(isinstance(t, dict) and ("role" in t or "from" in t) for t in item):
        return {"messages": item}
    return None


def iter_json(path: Path) -> Iterator[dict[str, Any]]:
    try:
        with open(path, encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except json.JSONDecodeError:
        yield from iter_jsonl(path)
        return
    for item in _rows_from_json(data):
        row = _as_row(item)
        if row is not None:
            yield row


def iter_jsonl(path: Path) -> Iterator[dict[str, Any]]:
    with open(path, encoding="utf-8-sig", errors="replace") as fh:
        for number, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError as exc:
                raise DataError(f"line {number} is not valid JSON ({exc.msg})") from None
            row = _as_row(item)
            if row is not None:
                yield row


def iter_text(text: str, chunk_chars: int = 2000) -> Iterator[dict[str, Any]]:
    for chunk in split_text(text, chunk_chars):
        yield {"text": chunk}


def iter_zip(path: Path, chunk_chars: int = 2000) -> Iterator[dict[str, Any]]:
    """Text rows from the .txt / .md members of a zip; members are read in memory, never extracted."""
    with zipfile.ZipFile(path) as zf:
        members = [m for m in zf.infolist() if not m.is_dir() and m.filename.lower().endswith(TEXT_EXT)
                   and not Path(m.filename).name.startswith(".") and "__MACOSX" not in m.filename]
        if not members:
            raise DataError("the zip holds no .txt or .md files")
        if len(members) > ZIP_MAX_MEMBERS:
            raise DataError(f"the zip holds more than {ZIP_MAX_MEMBERS} text files")
        total = 0
        for member in sorted(members, key=lambda m: m.filename):
            if member.compress_size and member.file_size / max(1, member.compress_size) > ZIP_MAX_RATIO and member.file_size > 10 * 1024 ** 2:
                raise DataError(f"{member.filename}: suspicious compression ratio")
            total += member.file_size
            if total > ZIP_MAX_BYTES:
                raise DataError(f"the zip unpacks to more than {ZIP_MAX_BYTES // 1024 ** 3} GB of text")
            with zf.open(member) as fh:
                raw = fh.read(member.file_size + 1)
            if len(raw) > member.file_size:
                raise DataError(f"{member.filename}: size does not match the zip directory")
            yield from iter_text(raw.decode("utf-8", errors="replace"), chunk_chars)


def iter_file(path: Path, chunk_chars: int = 2000) -> tuple[str, Iterator[dict[str, Any]]]:
    kind = sniff_kind(path)
    if kind == "parquet":
        return kind, iter_parquet(path)
    if kind == "zip":
        return kind, iter_zip(path, chunk_chars)
    if kind == "csv":
        return kind, iter_csv(path, ",")
    if kind == "tsv":
        return kind, iter_csv(path, "\t")
    if kind == "json":
        return kind, iter_json(path)
    if kind == "jsonl":
        return kind, iter_jsonl(path)
    return kind, iter_text(path.read_text(encoding="utf-8", errors="replace"), chunk_chars)


def normalise_file(path: Path, out: Path, max_rows: int = MAX_ROWS, chunk_chars: int = 2000,
                   tick: Callable[[int], None] | None = None) -> dict[str, Any]:
    """Read any supported file into out (data.jsonl); returns the summary (rows, columns, preview, guesses)."""
    kind, rows = iter_file(path, chunk_chars)
    writer = JsonlWriter(out, max_rows)
    try:
        for row in rows:
            if not writer.add(row):
                break
            if tick and writer.rows % 1000 == 0:
                tick(writer.rows)
    except DataError:
        writer.abort()
        raise
    except (UnicodeDecodeError, zipfile.BadZipFile, csv.Error) as exc:
        writer.abort()
        raise DataError(f"cannot read the {kind} file: {exc}") from None
    except Exception as exc:  # pyarrow errors and friends
        writer.abort()
        if type(exc).__module__.startswith(("pyarrow", "json")):
            raise DataError(f"cannot read the {kind} file: {exc}") from None
        raise
    summary = writer.finish()
    if summary["rows"] == 0:
        raise DataError("the file holds no rows")
    summary["source_kind"] = kind
    return summary


def import_hub(repo: str, subset: str | None, split: str, revision: str | None, max_rows: int, out: Path,
               tick: Callable[[int, int | None], None] | None = None, cancelled: Callable[[], bool] = lambda: False,
               cache_dir: str | None = None) -> dict[str, Any]:
    """Stream up to max_rows rows of a Hub dataset split into out (data.jsonl). Remote code is never run."""
    import datasets

    kwargs: dict[str, Any] = {"split": split, "streaming": True}
    if subset:
        kwargs["name"] = subset
    if revision:
        kwargs["revision"] = revision
    if cache_dir:
        kwargs["cache_dir"] = cache_dir
    try:
        ds = datasets.load_dataset(repo, **kwargs)
    except Exception as exc:  # noqa: BLE001 - the message is what the user needs (gated, unknown split, ...)
        raise DataError(f"cannot load {repo}" + (f" ({subset})" if subset else "") + f" split {split}: "
                        f"{type(exc).__name__}: {str(exc)[:500]}") from None
    total = None
    try:
        info = ds.info.splits.get(split) if ds.info and ds.info.splits else None
        total = min(max_rows, int(info.num_examples)) if info and info.num_examples else None
    except Exception:  # noqa: BLE001
        total = None
    writer = JsonlWriter(out, max_rows)
    try:
        for row in ds:
            if not writer.add(row):
                break
            if writer.rows % 500 == 0:
                if cancelled():
                    writer.abort()
                    raise InterruptedError("cancelled")
                if tick:
                    tick(writer.rows, total)
    except InterruptedError:
        raise
    except Exception:
        writer.abort()
        raise
    summary = writer.finish()
    if summary["rows"] == 0:
        raise DataError(f"{repo} split {split} has no rows")
    summary["features"] = {k: str(v) for k, v in (ds.features or {}).items()} if getattr(ds, "features", None) else {}
    return summary


def read_jsonl(path: Path, limit: int | None = None) -> list[dict[str, Any]]:
    rows = []
    with open(path, encoding="utf-8") as fh:
        for number, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError as exc:
                raise DataError(f"{path.name} line {number} is not valid JSON ({exc.msg})") from None
            if isinstance(item, dict):
                rows.append(item)
            if limit and len(rows) >= limit:
                break
    return rows


def read_rows(path: Path, chunk_chars: int = 2000) -> list[dict[str, Any]]:
    """All rows of a dataset file (data.jsonl, or any supported upload) for training."""
    if path.suffix.lower() == ".jsonl":
        return read_jsonl(path)
    _kind, rows = iter_file(path, chunk_chars)
    return list(rows)
