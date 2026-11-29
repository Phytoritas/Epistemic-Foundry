from __future__ import annotations

import pytest

from epistemic_foundry.domain.evolution_hashing import (
    EvolutionCanonicalizationError,
    canonical_json,
)
from epistemic_foundry.domain.hashing import canonical_json as contract_canonical_json


@pytest.mark.parametrize(
    ("value", "expected"),
    (
        (-0.0, b"0"),
        (1e-6, b"0.000001"),
        (1e-7, b"1e-7"),
        (2**53 - 1, b"9007199254740991"),
    ),
)
def test_canonical_json_matches_ecmascript_numeric_boundaries(
    value: int | float,
    expected: bytes,
) -> None:
    assert canonical_json(value) == expected


@pytest.mark.parametrize(
    "value",
    (2**53, float(2**53), float("inf"), float("nan")),
)
def test_canonical_json_rejects_numbers_outside_safe_finite_domain(
    value: int | float,
) -> None:
    with pytest.raises(EvolutionCanonicalizationError):
        canonical_json(value)


def test_canonical_json_uses_utf16_key_order_and_rejects_lone_surrogates() -> None:
    assert canonical_json({"\ue000": 1, "😀": 2}) == (
        '{"😀":2,"\ue000":1}'.encode("utf-8")
    )
    with pytest.raises(EvolutionCanonicalizationError):
        canonical_json({"bad": "\ud800"})


def test_evolution_profile_has_one_cross_runtime_composite_byte_form() -> None:
    assert canonical_json(
        {
            "\ue000": 1e-7,
            "😀": [-0.0, 1e-6, 333333333.33333329, 5e-324],
        }
    ) == (
        '{"😀":[0,0.000001,333333333.3333333,5e-324],"\ue000":1e-7}'.encode(
            "utf-8"
        )
    )


def test_evolution_safe_profile_does_not_narrow_c03_integer_preservation() -> None:
    assert contract_canonical_json(2**53) == b"9007199254740992"
