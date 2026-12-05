# Design & implementation documents

Supporting documents for `dsh-mattermost`. Start with the repository root
[`README.md`](../README.md) for what the plugin is and how to configure it; these
files go deeper on two areas of work and record how they were decided and built.

| Document | What it is |
| --- | --- |
| [`FAULT-OBSERVABILITY-AUDIT.md`](./FAULT-OBSERVABILITY-AUDIT.md) | Pre-change audit of fault handling: what was known to be weak, and the plan agreed before any code moved. |
| [`FAULT-OBSERVABILITY-REPORT.md`](./FAULT-OBSERVABILITY-REPORT.md) | Implementation report for that work — what changed, what is guaranteed, and what is deliberately not. |
| [`SCHEDULER-DESIGN.md`](./SCHEDULER-DESIGN.md) | Architecture design for durable delayed jobs: storage shape, scheduling semantics, recovery. |
| [`SCHEDULER-IMPLEMENTATION-REPORT.md`](./SCHEDULER-IMPLEMENTATION-REPORT.md) | Implementation report for the scheduler, section-numbered against the design. |

The two `*-AUDIT`/`*-DESIGN` files are the pre-implementation reasoning; the two
`*-REPORT` files are the record of what was actually built. Where they disagree,
the report supersedes the design.

## Note on paths in these documents

These are historical records written before the repository was reorganised into
`docs/` and `tests/`. They still refer to the old top-level test directories and
to `README.md` / `SCHEDULER-DESIGN.md` by bare name. The translations are:

| Name used in these documents | Current location |
| --- | --- |
| `feature-test/` | `tests/feature/` |
| `scheduler-test/` | `tests/scheduler/` |
| `deploy/tests/` | `tests/deploy/` |
| `README.md`, `SCHEDULER-DESIGN.md` | `README.md` (root), `docs/SCHEDULER-DESIGN.md` |

Committed hashes and tags quoted here refer to a Git history that is **not** included in this public snapshot.
