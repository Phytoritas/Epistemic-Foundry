"""Single authority for which repository files are release-bundle content.

The builder and the validator both import this module, so they cannot
disagree about what the bundle is.

Membership starts from the files the repository distributes:

* In a Git checkout (the root carries `.git`) the candidates are the tracked
  files (`git ls-files`).
  Ignored and untracked material in the working tree -- local notes, run
  state, caches, stale manifests -- therefore never becomes bundle content,
  whatever the working tree holds.  Tracked paths contribute their current
  working-tree bytes.
* Any other directory, such as an extracted release archive, contributes the
  files present, because the archive is the bundle.

Two rules then narrow the candidates:

1. Unconditional exclusions: version control, local agent state, installed
   dependencies, caches, and the manifest files that cannot hash themselves.
2. `artifacts/` content ships only at the exact paths the development
   manifest declares as evidence.

Only `copy_bundle` writes, and only into a destination the caller owns.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import yaml

#: The manifest cannot hash itself as one of its own inputs.
SELF_EXCLUDED = frozenset({"PACKAGE_MANIFEST.json", "MANIFEST.sha256"})

#: Trees that are never bundle content: version control, local runtime state,
#: installed dependencies, tool caches and build output.
NON_BUNDLE_PREFIXES: tuple[str, ...] = (
    ".git/",
    ".ai-bridge/",
    ".rah/",
    ".venv/",
    "__pycache__/",
    ".pytest_cache/",
    ".ruff_cache/",
    "node_modules/",
    "build/",
    "dist/",
)

NON_BUNDLE_SUFFIXES = (".pyc", ".pyo", ".egg-info")


class EvidenceDeclarationError(RuntimeError):
    """A declared evidence path cannot be resolved to exact bundle members."""


class RepositoryListingError(RuntimeError):
    """A Git working tree could not report its tracked files."""


def is_git_checkout(root: Path) -> bool:
    """True when `root` is the top of a Git checkout (`.git` directory or worktree file)."""
    return (root / ".git").exists()


def repository_files(root: Path) -> tuple[str, ...]:
    """Candidate files as sorted repository-relative POSIX paths.

    A Git checkout must list its tracked files.  If Git cannot do so the
    listing fails instead of falling back to the working tree, because that
    fallback would admit every ignored local file.
    """
    if not is_git_checkout(root):
        return tuple(
            sorted(path.relative_to(root).as_posix() for path in root.rglob("*") if path.is_file())
        )
    try:
        listing = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z", "--cached"],
            capture_output=True,
            check=False,
        )
    except OSError as cause:
        raise RepositoryListingError(f"git is required to list tracked files under {root}: {cause}") from cause
    if listing.returncode != 0:
        message = listing.stderr.decode("utf-8", errors="replace").strip()
        raise RepositoryListingError(f"git ls-files failed under {root}: {message}")
    tracked = {entry for entry in listing.stdout.decode("utf-8").split("\0") if entry}
    # A tracked path deleted from the working tree is a pending deletion, not
    # content; directories (submodules) are not files.
    return tuple(sorted(rel for rel in tracked if (root / rel).is_file()))


def load_declared_evidence_paths(repo_root: Path) -> frozenset[str]:
    """Collect the exact evidence files the development manifest declares.

    `artifacts/` holds thousands of working files; only the paths a work
    package names are release content.  A wildcard entry has no frozen
    expansion contract, so it is refused rather than guessed at.
    """
    manifest_path = repo_root / "manifests" / "development_manifest.yaml"
    document = yaml.safe_load(manifest_path.read_text(encoding="utf-8"))

    declared: set[str] = set()
    wildcards: list[str] = []
    for package in document.get("work_packages", []):
        for entry in package.get("evidence_artifacts", []) or []:
            value = str(entry)
            if "*" in value:
                wildcards.append(value)
                continue
            if value.startswith("/") or ".." in Path(value).parts:
                raise EvidenceDeclarationError(
                    f"evidence path escapes the repository: {value}"
                )
            declared.add(value)

    if wildcards:
        # SPEC_GAP: no frozen semantics say whether a wildcard evidence entry
        # means "every current match" or "at least one".  Expanding it here
        # would invent a release contract.
        raise EvidenceDeclarationError(
            "evidence_artifacts wildcard entries have no frozen expansion "
            f"semantics: {sorted(wildcards)}"
        )
    return frozenset(declared)


def is_bundle_path(relative_path: str, *, declared_evidence_paths: frozenset[str]) -> bool:
    """Decide membership for one repository-relative POSIX path."""
    if relative_path in SELF_EXCLUDED:
        return False
    if relative_path.endswith(NON_BUNDLE_SUFFIXES):
        return False
    if any(f"/{marker}" in f"/{relative_path}" for marker in ("__pycache__/", ".pytest_cache/")):
        return False

    if relative_path.startswith("artifacts/"):
        return relative_path in declared_evidence_paths

    return not any(
        relative_path == prefix.rstrip("/") or relative_path.startswith(prefix)
        for prefix in NON_BUNDLE_PREFIXES
    )


def iter_bundle_files(repo_root: Path) -> tuple[Path, ...]:
    """Every bundle file under `repo_root`, deterministically ordered."""
    declared = load_declared_evidence_paths(repo_root)
    return tuple(
        repo_root / rel
        for rel in repository_files(repo_root)
        if is_bundle_path(rel, declared_evidence_paths=declared)
    )


def copy_bundle(repo_root: Path, destination: Path) -> tuple[str, ...]:
    """Copy every bundle file into `destination` and return the copied paths."""
    copied: list[str] = []
    for source in iter_bundle_files(repo_root):
        rel = source.relative_to(repo_root).as_posix()
        target = destination / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        copied.append(rel)
    return tuple(copied)
