"""A small JSON Schema validator, so every worker enforces exactly the limits its manifest.json publishes.

Only the subset the manifests use is implemented (no external dependency: the model environments differ and most have
no `jsonschema`): type, enum, const, minimum, maximum, exclusiveMinimum, multipleOf, minLength, maxLength, pattern,
items, minItems, maxItems, properties, required, additionalProperties, default, anyOf, nullable via type lists.

validate() returns a copy of the value with defaults filled in, or raises SpecError naming the offending field.
"""
from __future__ import annotations

import copy
import re
from typing import Any

from .errors import SpecError

_TYPES = {
    "string": lambda v: isinstance(v, str),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
    "array": lambda v: isinstance(v, list),
    "object": lambda v: isinstance(v, dict),
    "null": lambda v: v is None,
}


def _fail(path: str, message: str) -> None:
    raise SpecError(f"{path or 'spec'}: {message}", field=path or None)


def validate(value: Any, schema: dict, path: str = "") -> Any:
    if "anyOf" in schema:
        last: SpecError | None = None
        for option in schema["anyOf"]:
            try:
                return validate(value, option, path)
            except SpecError as exc:
                last = exc
        raise last or SpecError(f"{path or 'spec'}: no allowed form matches", field=path or None)
    types = schema.get("type")
    if types is not None:
        names = types if isinstance(types, list) else [types]
        # JSON has one number type: accept 3.0 where an integer is asked for (the legacy pydantic models did).
        if "integer" in names and isinstance(value, float) and value.is_integer():
            value = int(value)
        if not any(_TYPES[n](value) for n in names):
            _fail(path, f"must be {' or '.join(names)}")
    if value is None:
        return None
    if "const" in schema and value != schema["const"]:
        _fail(path, f"must be {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        _fail(path, "must be one of " + ", ".join(map(str, schema["enum"])))
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if "minimum" in schema and value < schema["minimum"]:
            _fail(path, f"must be at least {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            _fail(path, f"must be at most {schema['maximum']}")
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            _fail(path, f"must be greater than {schema['exclusiveMinimum']}")
        if "multipleOf" in schema and value % schema["multipleOf"]:
            _fail(path, f"must be a multiple of {schema['multipleOf']}")
        return value
    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            _fail(path, f"must be at least {schema['minLength']} characters")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            _fail(path, f"must be at most {schema['maxLength']} characters")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            _fail(path, "has an invalid format")
        return value
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            _fail(path, f"needs at least {schema['minItems']} items")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            _fail(path, f"allows at most {schema['maxItems']} items")
        items = schema.get("items")
        if items:
            return [validate(v, items, f"{path}[{i}]") for i, v in enumerate(value)]
        return list(value)
    if isinstance(value, dict):
        props = schema.get("properties", {})
        out: dict[str, Any] = {}
        extra = schema.get("additionalProperties", True)
        for key, item in value.items():
            sub = f"{path}.{key}" if path else key
            if key in props:
                out[key] = validate(item, props[key], sub)
            elif extra is False:
                _fail(sub, "is not a known field")
            elif isinstance(extra, dict):
                out[key] = validate(item, extra, sub)
            else:
                out[key] = item
        for key, prop in props.items():
            if key not in out and "default" in prop:
                out[key] = copy.deepcopy(prop["default"])
        for key in schema.get("required", []):
            if key not in out:
                _fail(f"{path}.{key}" if path else key, "is required")
        return out
    return value
