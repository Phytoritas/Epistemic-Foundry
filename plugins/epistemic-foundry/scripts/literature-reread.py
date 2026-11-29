"""Continue a saved hypothesis after model-requested local source rereading."""
from pathlib import Path
import runpy
import sys

package_root = Path(__file__).resolve().parents[1] / "runtime" / "python"
if not (package_root / "epistemic_foundry").is_dir():
    raise SystemExit("Build the plugin before using its literature rereading command.")
sys.path.insert(0, str(package_root))
runpy.run_module("epistemic_foundry.adapters.v4_t05.literature_reread", run_name="__main__")
