from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from epistemic_foundry.security.v4_s05.threat_controls import (
    _EXECUTION_CONTROLLED_THREATS,
    INCIDENT_ACTIONS,
    THREAT_MODEL_PATH,
    ThreatControlError,
    _mutable_candidate_vocabulary,
    build_threat_coverage,
    sandbox_classes,
    threat_register,
)

ROOT = Path(__file__).resolve().parents[1]


def threat_model_contract() -> dict:
    return yaml.safe_load((ROOT / THREAT_MODEL_PATH).read_text(encoding="utf-8"))


def test_installed_candidate_vocabulary_matches_the_c05_source_index() -> None:
    index = json.loads(
        (ROOT / "schemas" / "v4_c05" / "family-index.json").read_text(
            encoding="utf-8"
        )
    )
    expected = [
        entry.rsplit("/", 1)[-1].removesuffix(".schema.json")
        for entry in index["mutable_search_space"]
    ]

    assert _mutable_candidate_vocabulary() == expected


def test_installed_sandbox_classes_match_the_threat_model() -> None:
    declared = threat_model_contract()["sandbox_classes"]

    assert all(str(entry["description"]).strip() for entry in declared)
    assert sandbox_classes() == tuple(entry["id"] for entry in declared)


def test_installed_execution_threat_subset_is_declared_by_the_threat_model() -> None:
    declared = {
        row["threat"]: row["control"]
        for row in threat_model_contract()["high_priority_threats"]
    }

    assert threat_register() == declared
    assert set(_EXECUTION_CONTROLLED_THREATS) <= set(declared)


def test_leakage_incident_actions_follow_the_threat_model_order() -> None:
    prescribed = threat_model_contract()["incident_actions"]
    positions = [prescribed.index(action) for action in INCIDENT_ACTIONS]

    assert positions == sorted(positions)
    assert len(set(INCIDENT_ACTIONS)) == len(INCIDENT_ACTIONS)


def test_threat_coverage_binds_every_registered_threat_exactly() -> None:
    register = threat_register()
    evidence = {threat: [f"ART-{index}"] for index, threat in enumerate(register)}

    coverage = build_threat_coverage(run_id="RUN-1", control_evidence=evidence)

    assert coverage["threat_model_path"] == THREAT_MODEL_PATH
    assert sorted(coverage["threats"]) == sorted(register)
    assert all(
        coverage["threats"][threat]["control"] == control
        for threat, control in register.items()
    )

    omitted = dict(evidence)
    first_threat = next(iter(register))
    del omitted[first_threat]
    with pytest.raises(ThreatControlError) as uncovered:
        build_threat_coverage(run_id="RUN-1", control_evidence=omitted)
    assert uncovered.value.code == "THREAT_UNCOVERED"
    assert uncovered.value.context == {"uncovered": [first_threat]}

    padded = {**evidence, "unregistered threat": ["ART-X"]}
    with pytest.raises(ThreatControlError) as undeclared:
        build_threat_coverage(run_id="RUN-1", control_evidence=padded)
    assert undeclared.value.code == "THREAT_UNDECLARED"
    assert undeclared.value.context == {"undeclared": ["unregistered threat"]}
