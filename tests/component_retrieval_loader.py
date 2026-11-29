"""Load the filesystem-backed retrieval component under one package identity."""

from __future__ import annotations

import importlib
import importlib.util
import sys
from pathlib import Path
from types import ModuleType


ROOT = Path(__file__).resolve().parents[1]
COMPONENT_ROOT = ROOT / "python" / "epistemic_foundry" / "retrieval"
PACKAGE_NAME = "ef_test_retrieval_component"


def _load_package() -> None:
    if PACKAGE_NAME in sys.modules:
        return
    spec = importlib.util.spec_from_file_location(
        PACKAGE_NAME,
        COMPONENT_ROOT / "component.py",
        submodule_search_locations=[str(COMPONENT_ROOT)],
    )
    assert spec is not None and spec.loader is not None
    package = importlib.util.module_from_spec(spec)
    sys.modules[PACKAGE_NAME] = package
    try:
        spec.loader.exec_module(package)
    except BaseException:
        sys.modules.pop(PACKAGE_NAME, None)
        raise


def load_retrieval_contracts() -> tuple[ModuleType, ModuleType]:
    """Return O02 and O01 contracts that share one canonical class identity."""

    _load_package()
    lanes = importlib.import_module(f"{PACKAGE_NAME}.lanes.contracts")
    planning = importlib.import_module(f"{PACKAGE_NAME}.planning.contracts")
    return lanes, planning
