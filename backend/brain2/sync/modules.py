"""Module sync: what a BRAIN2 module writes to (and reads back from) its sync branch.

Every module other than the vaults syncs through a dedicated clone of its own branch
(``brain2-<module>/main``, see :func:`brain2.sync.branchsync.branch_for`). A sync of one module:

1. ``export_to(dir)`` writes the module's current state as files into the clone,
2. :class:`~brain2.sync.branchsync.BranchSync` commits, merges everybody else's work and pushes,
3. ``import_from(dir)`` loads the merged files back into the module.

Exports should be deterministic (sorted keys, stable names, no timestamps that change when nothing
else did) so an unchanged module never produces a commit.

A module may also define ``merge(path, base, ours, theirs) -> bytes | None``: when git can't merge
one of its files line by line, BRAIN2 calls it with the three versions (``None`` = the file doesn't
exist on that side) and, if it returns content, uses it instead of asking the user. JSON modules can
use :func:`merge_json` to merge key by key, so two machines changing different keys never conflict.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Protocol, runtime_checkable

_MISSING = object()


class MergeConflict(Exception):
    """Both sides changed the same value differently."""

    def __init__(self, path: list[str]):
        super().__init__("/".join(path) or "(document)")
        self.path = path


def merge_json(base: Any, ours: Any, theirs: Any, _path: list[str] | None = None, *, prefer: str | None = None) -> Any:
    """Three-way merge of JSON values, key by key (objects recursively).

    A missing key is a value too: removing a key on one side and leaving it alone on the other removes it.
    When one value changed differently on both sides, raises :class:`MergeConflict`, or, with
    ``prefer="ours"`` / ``"theirs"``, keeps that side's value for that key only (everything that
    doesn't conflict is still merged).
    """
    path = _path or []
    if ours == theirs:
        return ours
    if ours == base:
        return theirs
    if theirs == base:
        return ours
    if isinstance(ours, dict) and isinstance(theirs, dict):
        b = base if isinstance(base, dict) else {}
        out: dict[str, Any] = {}
        for k in list(ours) + [k for k in theirs if k not in ours]:
            v = merge_json(b.get(k, _MISSING), ours.get(k, _MISSING), theirs.get(k, _MISSING), [*path, k],
                           prefer=prefer)
            if v is not _MISSING:
                out[k] = v
        return out
    if prefer == "ours":
        return ours
    if prefer == "theirs":
        return theirs
    raise MergeConflict(path)


@runtime_checkable
class ModuleSync(Protocol):
    #: one of :data:`brain2.sync.branchsync.MODULES` (``configs``, ``calendars``, ...)
    id: str
    #: shown in Settings > Sync & Backup
    label: str

    def export_to(self, folder: Path) -> None:
        """Write the module's current state into ``folder`` (the clone's working tree)."""

    def import_from(self, folder: Path) -> dict[str, Any]:
        """Load the (merged) files of ``folder`` into the module; returns a short summary for the UI."""


class ModuleImportError(Exception):
    """The synced files can't be loaded (e.g. a hand-edited file that is no longer valid)."""

    status = 400
