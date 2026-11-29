"""Bounded, decoder-aware concealment checks shared by verifier boundaries."""

from __future__ import annotations

import base64
import binascii
import re
from collections import deque
from dataclasses import dataclass
from typing import Any
from urllib.parse import unquote_to_bytes

from ..domain.vocabularies import WireToken

MAX_MESSAGE_BYTES = 16_777_216
MAX_ENCODED_REPRESENTATIONS = 65_536
MAX_DECODED_SCAN_BYTES = MAX_MESSAGE_BYTES * 2
MAX_DECODING_CANDIDATES = MAX_MESSAGE_BYTES * 2
MAX_DECODING_CANDIDATE_BYTES = MAX_DECODED_SCAN_BYTES * 16
MAX_FORBIDDEN_MATERIAL_VALUES = 1_024
MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES = 6
MAX_FORBIDDEN_MATERIAL_VALUE_BYTES = 4_096
MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES = 65_536
MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES = MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES
MAX_FORBIDDEN_MATCHER_STATES = 131_072

_FORBIDDEN_KEY_PARTS = (
    "api_key",
    "credential",
    "hidden",
    WireToken.LOWER_HOLDOUT.value,
    "private_metric",
    WireToken.LOWER_SECRET.value,
    "evaluator_bytes",
    "evaluator_source",
)
_EMBEDDED_BASE64_TOKEN = re.compile(
    r"(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{8,}={0,2}"
)


class ConcealedMaterialViolation(ValueError):
    """Concealed verifier material reached a non-concealed boundary."""


@dataclass(frozen=True)
class _PatternAutomaton:
    transitions: tuple[dict[int, int], ...]
    failures: tuple[int, ...]
    terminal: tuple[bool, ...]


@dataclass(frozen=True)
class ConcealedMaterialGuard:
    exact: _PatternAutomaton
    folded_hash: _PatternAutomaton
    has_patterns: bool

    def matches(self, value: bytes) -> bool:
        """Match exact material and case-insensitive hash forms in one byte pass."""

        exact_state = 0
        folded_state = 0
        for octet in value:
            exact_state = _advance_pattern(self.exact, exact_state, octet)
            folded_octet = octet + 32 if 65 <= octet <= 90 else octet
            folded_state = _advance_pattern(
                self.folded_hash,
                folded_state,
                folded_octet,
            )
            if self.exact.terminal[exact_state] or self.folded_hash.terminal[
                folded_state
            ]:
                return True
        return False


@dataclass
class _InspectionBudget:
    representations: int = 0
    scanned_bytes: int = 0
    decoding_candidates: int = 0
    decoding_candidate_bytes: int = 0

    def charge(self, value: bytes) -> None:
        if len(value) > MAX_MESSAGE_BYTES:
            raise ConcealedMaterialViolation(
                "concealed-material inspection input exceeds the wire limit"
            )
        if (
            self.representations >= MAX_ENCODED_REPRESENTATIONS
            or self.scanned_bytes + len(value) > MAX_DECODED_SCAN_BYTES
        ):
            raise ConcealedMaterialViolation(
                "concealed-material inspection exceeds the bounded scan budget"
            )
        self.representations += 1
        self.scanned_bytes += len(value)

    def charge_decoding_candidate(self, value: str) -> None:
        try:
            candidate_bytes = len(value.encode("utf-8"))
        except UnicodeEncodeError as error:
            raise ConcealedMaterialViolation(
                "concealed-material decoding candidate is not UTF-8 text"
            ) from error
        if (
            self.decoding_candidates >= MAX_DECODING_CANDIDATES
            or self.decoding_candidate_bytes + candidate_bytes
            > MAX_DECODING_CANDIDATE_BYTES
        ):
            raise ConcealedMaterialViolation(
                "concealed-material decoding work exceeds the bounded inspection budget"
            )
        self.decoding_candidates += 1
        self.decoding_candidate_bytes += candidate_bytes

    def charge_decoded(self, value: bytes) -> None:
        if len(value) > MAX_MESSAGE_BYTES:
            raise ConcealedMaterialViolation(
                "concealed-material decoded value exceeds the wire limit"
            )
        if self.scanned_bytes + len(value) > MAX_DECODED_SCAN_BYTES:
            raise ConcealedMaterialViolation(
                "concealed-material inspection exceeds the bounded scan budget"
            )
        self.scanned_bytes += len(value)


def _build_pattern_automaton(
    patterns: tuple[bytes, ...],
    *,
    state_limit: int,
) -> _PatternAutomaton:
    transitions: list[dict[int, int]] = [{}]
    failures = [0]
    terminal = [False]
    for pattern in patterns:
        state = 0
        for octet in pattern:
            child = transitions[state].get(octet)
            if child is None:
                if len(transitions) >= state_limit:
                    raise ConcealedMaterialViolation(
                        "concealed-material matcher exceeds the bounded state budget"
                    )
                child = len(transitions)
                transitions[state][octet] = child
                transitions.append({})
                failures.append(0)
                terminal.append(False)
            state = child
        terminal[state] = True

    pending: deque[int] = deque(transitions[0].values())
    while pending:
        state = pending.popleft()
        for octet, child in transitions[state].items():
            pending.append(child)
            fallback = failures[state]
            while fallback and octet not in transitions[fallback]:
                fallback = failures[fallback]
            failures[child] = transitions[fallback].get(octet, 0)
            terminal[child] = terminal[child] or terminal[failures[child]]
    return _PatternAutomaton(
        transitions=tuple(transitions),
        failures=tuple(failures),
        terminal=tuple(terminal),
    )


def _advance_pattern(
    automaton: _PatternAutomaton,
    state: int,
    octet: int,
) -> int:
    while state and octet not in automaton.transitions[state]:
        state = automaton.failures[state]
    return automaton.transitions[state].get(octet, 0)


def concealed_material_guard(
    *,
    forbidden_material_tokens: tuple[str, ...] = (),
    forbidden_material_hashes: tuple[str, ...] = (),
    forbidden_material_bytes: tuple[bytes, ...] = (),
) -> ConcealedMaterialGuard:
    """Qualify bounded forbidden material and compile one multi-pattern matcher."""

    variants: set[str] = set()
    normalized_hash_fragments: set[bytes] = set()
    material_value_count = 0
    material_value_bytes = 0
    for label, values in (
        ("forbidden material token", forbidden_material_tokens),
        ("forbidden material hash", forbidden_material_hashes),
    ):
        if type(values) is not tuple:
            raise ValueError(f"{label} set must be a tuple")
        for value in values:
            if type(value) is not str or not value:
                raise ValueError(f"{label} must be non-empty text")
            try:
                encoded_value = value.encode("utf-8")
            except UnicodeEncodeError as error:
                raise ValueError(f"{label} must be UTF-8 text") from error
            material_value_count += 1
            material_value_bytes += len(encoded_value)
            if (
                material_value_count > MAX_FORBIDDEN_MATERIAL_VALUES
                or len(encoded_value) > MAX_FORBIDDEN_MATERIAL_VALUE_BYTES
                or material_value_bytes > MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES
            ):
                raise ConcealedMaterialViolation(
                    "concealed-material handles exceed the bounded qualification budget"
                )
            if (
                label.endswith("token")
                and len(encoded_value) < MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES
            ):
                raise ConcealedMaterialViolation(
                    "concealed-material handle is too short for unambiguous encoded inspection"
                )
            if label.endswith("hash") and re.fullmatch(
                r"sha256:[0-9a-f]{64}", value
            ) is None:
                raise ValueError(
                    "forbidden material hash must be a canonical SHA-256 digest"
                )
            variants.add(value)
            if label.endswith("hash") and value.startswith("sha256:"):
                variants.add(value[len("sha256:") :])
            if label.endswith("hash") and re.fullmatch(
                r"sha256:[0-9a-fA-F]{64}", value, flags=re.IGNORECASE
            ):
                normalized = value.casefold()
                normalized_hash_fragments.update(
                    {
                        normalized.encode("ascii"),
                        normalized[len("sha256:") :].encode("ascii"),
                    }
                )

    raw_fragments = {value.encode("utf-8") for value in variants}
    if type(forbidden_material_bytes) is not tuple:
        raise ValueError("forbidden material byte set must be a tuple")
    for value in forbidden_material_bytes:
        if type(value) is not bytes or not value:
            raise ValueError("forbidden material bytes must be non-empty bytes")
        if len(value) < MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES:
            raise ConcealedMaterialViolation(
                "concealed-material bytes are too short for unambiguous encoded inspection"
            )
        material_value_count += 1
        material_value_bytes += len(value)
        if (
            material_value_count > MAX_FORBIDDEN_MATERIAL_VALUES
            or len(value) > MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES
            or material_value_bytes > MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES
        ):
            raise ConcealedMaterialViolation(
                "concealed-material bytes exceed the bounded qualification budget"
            )
        raw_fragments.add(value)
    for value in forbidden_material_hashes:
        if re.fullmatch(
            r"sha256:[0-9a-fA-F]{64}", value, flags=re.IGNORECASE
        ):
            raw_fragments.add(bytes.fromhex(value[len("sha256:") :]))

    exact_patterns = tuple(
        sorted(raw_fragments, key=lambda item: (-len(item), item))
    )
    folded_patterns = tuple(
        sorted(normalized_hash_fragments, key=lambda item: (-len(item), item))
    )
    exact = _build_pattern_automaton(
        exact_patterns,
        state_limit=MAX_FORBIDDEN_MATCHER_STATES - 1,
    )
    folded_state_limit = MAX_FORBIDDEN_MATCHER_STATES - len(exact.transitions)
    if folded_state_limit < 1:
        raise ConcealedMaterialViolation(
            "concealed-material matcher exceeds the bounded state budget"
        )
    folded_hash = _build_pattern_automaton(
        folded_patterns,
        state_limit=folded_state_limit,
    )
    return ConcealedMaterialGuard(
        exact=exact,
        folded_hash=folded_hash,
        has_patterns=bool(exact_patterns or folded_patterns),
    )


def _percent_decoding(value: str) -> bytes | None:
    if "%" not in value:
        return None
    try:
        decoded = unquote_to_bytes(value)
    except (UnicodeEncodeError, ValueError):
        return None
    return decoded if len(decoded) <= MAX_MESSAGE_BYTES else None


def _assert_encoded_decodings_concealment_free(
    value: str,
    *,
    seed: bytes,
    budget: _InspectionBudget,
    guard: ConcealedMaterialGuard,
    path: str,
) -> None:
    known_depths = {seed: 0}

    def add_decoding(decoded: bytes, *, depth: int) -> None:
        if len(decoded) > MAX_MESSAGE_BYTES:
            return
        known_depth = known_depths.get(decoded)
        if known_depth is not None and known_depth <= depth:
            return
        if known_depth is not None:
            known_depths[decoded] = depth
        elif len(known_depths) < MAX_ENCODED_REPRESENTATIONS:
            known_depths[decoded] = depth
        budget.charge_decoded(decoded)
        if guard.matches(decoded):
            raise ConcealedMaterialViolation(
                f"{path} contains encoded concealed material"
            )
        if depth < 2:
            inspect_text(decoded.decode("latin-1"), depth=depth + 1)

    def inspect_candidate(candidate: str, *, depth: int) -> None:
        budget.charge_decoding_candidate(candidate)
        percent_decoded = _percent_decoding(candidate)
        if percent_decoded is not None:
            add_decoding(percent_decoded, depth=depth)
        compact = "".join(candidate.split())
        if len(compact) < 4:
            return
        padded = compact + ("=" * (-len(compact) % 4))
        for altchars in (None, b"-_"):
            try:
                decoded = base64.b64decode(
                    padded.encode("ascii"),
                    altchars=altchars,
                    validate=True,
                )
            except (UnicodeEncodeError, binascii.Error):
                continue
            add_decoding(decoded, depth=depth)

    def inspect_text(text: str, *, depth: int) -> None:
        inspect_candidate(text.strip(), depth=depth)
        for match in _EMBEDDED_BASE64_TOKEN.finditer(text):
            start, end = match.span()
            width = end - start
            for leading_trim in range(min(4, width)):
                remaining = width - leading_trim
                for trailing_trim in range(min(4, remaining)):
                    candidate_end = end - trailing_trim if trailing_trim else end
                    if candidate_end - (start + leading_trim) < 8:
                        continue
                    inspect_candidate(
                        text[start + leading_trim : candidate_end],
                        depth=depth,
                    )
        lowered = text.lower()
        if lowered.startswith("data:") and "," in text:
            inspect_candidate(text.split(",", 1)[1].strip(), depth=depth)
        for marker in (";base64,", "base64:"):
            marker_index = lowered.find(marker)
            if marker_index >= 0:
                inspect_candidate(
                    text[marker_index + len(marker) :].strip(),
                    depth=depth,
                )

    inspect_text(value, depth=1)


def _assert_no_concealed_text(
    value: str,
    *,
    path: str,
    guard: ConcealedMaterialGuard,
    budget: _InspectionBudget,
    seed: bytes | None = None,
) -> None:
    if not guard.has_patterns:
        return
    if seed is None:
        try:
            seed = value.encode("utf-8")
        except UnicodeEncodeError as error:
            raise ConcealedMaterialViolation(
                f"{path} contains text that cannot be inspected as UTF-8"
            ) from error
    budget.charge(seed)
    if guard.matches(seed):
        raise ConcealedMaterialViolation(
            f"{path} contains concealed evaluation material"
        )
    _assert_encoded_decodings_concealment_free(
        value,
        seed=seed,
        budget=budget,
        guard=guard,
        path=path,
    )


def assert_no_hidden_material(
    value: Any,
    path: str = "payload",
    *,
    guard: ConcealedMaterialGuard | None = None,
    reject_forbidden_keys: bool = True,
    _budget: _InspectionBudget | None = None,
) -> None:
    """Reject concealed values with one object-wide budget.

    ``reject_forbidden_keys`` is semantic policy, separate from byte-level
    concealment. Trusted authority records may legitimately carry identifiers
    such as ``holdout_manifest_id`` while their keys and values still undergo
    the same decoder-aware material scan.
    """

    if guard is not None and _budget is None:
        _budget = _InspectionBudget()
    if type(value) is dict:
        for key, item in value.items():
            if type(key) is not str:
                raise ValueError(f"{path} contains a non-string key")
            if reject_forbidden_keys and any(
                part in key.lower() for part in _FORBIDDEN_KEY_PARTS
            ):
                raise ConcealedMaterialViolation(
                    f"{path} contains a forbidden material key"
                )
            if guard is not None:
                _assert_no_concealed_text(
                    key,
                    path=f"{path} key",
                    guard=guard,
                    budget=_budget,
                )
            assert_no_hidden_material(
                item,
                f"{path}.{key}",
                guard=guard,
                reject_forbidden_keys=reject_forbidden_keys,
                _budget=_budget,
            )
    elif type(value) in {list, tuple}:
        for index, item in enumerate(value):
            assert_no_hidden_material(
                item,
                f"{path}[{index}]",
                guard=guard,
                reject_forbidden_keys=reject_forbidden_keys,
                _budget=_budget,
            )
    elif type(value) is str and guard is not None:
        _assert_no_concealed_text(
            value,
            path=path,
            guard=guard,
            budget=_budget,
        )
    elif type(value) in {bytes, bytearray, memoryview} and guard is not None:
        raw = bytes(value)
        _assert_no_concealed_text(
            raw.decode("latin-1"),
            path=path,
            guard=guard,
            budget=_budget,
            seed=raw,
        )


__all__ = [
    "ConcealedMaterialGuard",
    "ConcealedMaterialViolation",
    "MAX_DECODING_CANDIDATES",
    "MAX_DECODING_CANDIDATE_BYTES",
    "MAX_DECODED_SCAN_BYTES",
    "MAX_ENCODED_REPRESENTATIONS",
    "MAX_FORBIDDEN_MATCHER_STATES",
    "MAX_FORBIDDEN_MATERIAL_BYTE_VALUE_BYTES",
    "MAX_FORBIDDEN_MATERIAL_TOTAL_BYTES",
    "MAX_FORBIDDEN_MATERIAL_VALUE_BYTES",
    "MAX_FORBIDDEN_MATERIAL_VALUES",
    "MAX_MESSAGE_BYTES",
    "MIN_FORBIDDEN_MATERIAL_TOKEN_BYTES",
    "assert_no_hidden_material",
    "concealed_material_guard",
]
