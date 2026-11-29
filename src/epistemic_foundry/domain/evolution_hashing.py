"""Safe JCS bytes for Python values that cross the Node checkpoint port.

C03's canonical schema profile intentionally preserves arbitrary JSON integers.
Evolution checkpoints have a narrower cross-runtime domain because JavaScript
cannot losslessly represent integers outside ``Number.MAX_SAFE_INTEGER``. This
module owns that adapter boundary without changing C03 artifact bytes.
"""

from __future__ import annotations

import json
import math
from typing import Any

from .hashing import sha256_hex

_MAX_SAFE_INTEGER = 2**53 - 1
_MIN_SAFE_INTEGER = -_MAX_SAFE_INTEGER


class EvolutionCanonicalizationError(ValueError):
    """A value cannot be represented by the Python/Node checkpoint profile."""


def _validated_string(value: str, label: str) -> str:
    for character in value:
        codepoint = ord(character)
        if 0xD800 <= codepoint <= 0xDFFF:
            raise EvolutionCanonicalizationError(
                f"{label} contains a lone surrogate"
            )
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as error:
        raise EvolutionCanonicalizationError(
            f"{label} is not valid UTF-8"
        ) from error
    return value


def _string_text(value: str, label: str) -> str:
    return json.dumps(
        _validated_string(value, label),
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _utf16_sort_key(value: str) -> bytes:
    return _validated_string(value, "object key").encode("utf-16-be")


def _number_text(value: int | float, label: str) -> str:
    if type(value) is int:
        if value < _MIN_SAFE_INTEGER or value > _MAX_SAFE_INTEGER:
            raise EvolutionCanonicalizationError(
                f"{label} exceeds the JavaScript safe-integer domain"
            )
        return str(value)
    if type(value) is not float or not math.isfinite(value):
        raise EvolutionCanonicalizationError(
            f"{label} is not a finite binary64 number"
        )
    if value == 0:
        return "0"
    if value.is_integer() and abs(value) > _MAX_SAFE_INTEGER:
        raise EvolutionCanonicalizationError(
            f"{label} exceeds the JavaScript safe-integer domain"
        )

    negative = value < 0
    token = repr(-value if negative else value).lower()
    mantissa, separator, exponent_text = token.partition("e")
    exponent = int(exponent_text) if separator else 0
    integer_part, point, fractional_part = mantissa.partition(".")
    digits = integer_part + (fractional_part if point else "")
    decimal_position = len(integer_part) + exponent
    while len(digits) > 1 and digits.startswith("0"):
        digits = digits[1:]
        decimal_position -= 1
    while len(digits) > 1 and digits.endswith("0"):
        digits = digits[:-1]

    magnitude = abs(value)
    if 1e-6 <= magnitude < 1e21:
        if decimal_position <= 0:
            rendered = "0." + ("0" * -decimal_position) + digits
        elif decimal_position >= len(digits):
            rendered = digits + ("0" * (decimal_position - len(digits)))
        else:
            rendered = digits[:decimal_position] + "." + digits[decimal_position:]
    else:
        coefficient = digits[0]
        if len(digits) > 1:
            coefficient += "." + digits[1:]
        scientific_exponent = decimal_position - 1
        sign = "+" if scientific_exponent >= 0 else "-"
        rendered = f"{coefficient}e{sign}{abs(scientific_exponent)}"
    return ("-" if negative else "") + rendered


def _canonical_text(value: Any, label: str, ancestors: set[int]) -> str:
    if value is None:
        return json.dumps(None, separators=(",", ":"))
    if type(value) is bool:
        return "true" if value else "false"
    if type(value) is str:
        return _string_text(value, label)
    if type(value) in {int, float}:
        return _number_text(value, label)

    identity = id(value)
    if identity in ancestors:
        raise EvolutionCanonicalizationError(f"{label} contains a cycle")
    if type(value) in {list, tuple}:
        ancestors.add(identity)
        try:
            return "[" + ",".join(
                _canonical_text(item, f"{label}[{index}]", ancestors)
                for index, item in enumerate(value)
            ) + "]"
        finally:
            ancestors.remove(identity)
    if type(value) is dict:
        if any(type(key) is not str for key in value):
            raise EvolutionCanonicalizationError(
                f"{label} contains a non-string object key"
            )
        ancestors.add(identity)
        try:
            return "{" + ",".join(
                _string_text(key, f"{label} key")
                + ":"
                + _canonical_text(value[key], f"{label}.{key}", ancestors)
                for key in sorted(value, key=_utf16_sort_key)
            ) + "}"
        finally:
            ancestors.remove(identity)
    raise EvolutionCanonicalizationError(
        f"{label} contains unsupported type {type(value)!r}"
    )


def canonical_json(payload: Any) -> bytes:
    """Serialize one value to the safe cross-runtime checkpoint byte form."""
    try:
        return _canonical_text(payload, "evolution JSON value", set()).encode(
            "utf-8"
        )
    except EvolutionCanonicalizationError:
        raise
    except (TypeError, ValueError, UnicodeEncodeError, RecursionError) as error:
        raise EvolutionCanonicalizationError(str(error)) from error


def sha256_of_payload(payload: Any) -> str:
    """Hash one evolution value after safe-JCS canonicalization."""
    return sha256_hex(canonical_json(payload))


def hash_excluding(payload: dict[str, Any], *exclude: str) -> str:
    """Hash an evolution record without self-referential fields."""
    reduced = {key: value for key, value in payload.items() if key not in exclude}
    return sha256_of_payload(reduced)


__all__ = [
    "EvolutionCanonicalizationError",
    "canonical_json",
    "hash_excluding",
    "sha256_of_payload",
]
