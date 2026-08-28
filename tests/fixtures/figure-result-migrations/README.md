# Figure-result migration fixtures

Each directory is a complete, non-empty attachment result snapshot: a
versioned manifest, its unchanged PNG, and (for detached schema v7 cases) the
formula-case JSON. Tests seed the directory byte-for-byte into the same
in-memory filesystem used by FigureResultStore.

The v1 through v6 snapshots must migrate to schema v7 without changing the
PNG. v6 additionally proves legacy embedded LaTeX becomes one detached case.
The v7 and beta.10 snapshots must be readable with zero filesystem writes.
Migration backups contain only JSON that will be rewritten; they never contain
the PNG payload.
