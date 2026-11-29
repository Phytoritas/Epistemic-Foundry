"""Open a read-only research graph from the installed plugin's own runtime."""
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "runtime" / "python"))
from epistemic_foundry.adapters.v4_t05.research_monitor import main

if __name__ == "__main__":
    raise SystemExit(main(assets_root=root / "ui"))
