# Changelog

All notable changes to this project are documented here.

## [0.3.2] - 2026-12-17

### Fixed

- **DSH compatibility range**: `engines.dsh` now declares
  `>=0.2.2-rc.5 <0.2.3-0 || >=0.3.0-rc.3 <0.3.1-0`. Executed on DSH 0.2.2-rc.5
  (rollback baseline) and 0.3.0-rc.3 (current production). In-range but not
  individually tested: DSH 0.2.2 final and subsequent 0.2.2 prereleases, plus
  0.3.0-rc.4+ and 0.3.0 final (same release lines). Rejected: 0.2.2-rc.4 and earlier, 0.2.3-alpha.1 and later
  0.2.x, 0.3.0-alpha.1 through 0.3.0-rc.2, 0.3.1-rc.1/0.3.1 and later, 0.4.0+.
  The previous `>=0.2.2-rc.5 <0.3.0` range excluded the 0.3.0 stable line (it
  admitted 0.3.0 prereleases only through semver's prerelease rule) and would
  reject 0.3.0 stable.
- **Peer ranges**: the six `@deepseek-ai/dsh-*` peer ranges now match
  `engines.dsh`; DSH's own compatibility check still uses `engines.dsh` alone.
- **Clean-install smoke test**: no longer hardcodes DSH 0.2.1-rc.2 and no longer
  compares an installed peer version to a semver range with string equality;
  it validates DSH against `engines.dsh` and each host peer against its range.

### Added

- `tests/r6/host-compat-tests.mjs`: checks the manifest against DSH's real
  compatibility evaluator, the accepted/rejected version matrix, DSH's
  engines-vs-peer precedence, and a real plugin import/config smoke test.

### Unchanged

- DSH 0.3.0-rc.3 host APIs used by the plugin (`ctx.agents`, `tools.guard`,
  `workingDirectory`, `sandbox/mode`, `approval/policy`, `sessionQuery`,
  `storageDomain`) were checked against the installed 0.3.0-rc.3 packages with
  no API change required.
- No change to the tool allowlist, workspace boundary, network default-off
  policy, or Mattermost runtime behavior.

## [0.3.1] - 2026-12-05

### Fixed

- **Workspace cwd alignment**: the Mattermost agent's host working directory is
  set to the plugin workspace on create, resume, adoption and the creation
  fallback; the policy guard reads that live projection on every call. Legitimate
  relative reads inside the workspace work again.
- **Root identity fail-closed (F1)**: a missing, untrusted or non-directory
  workspace root denies filesystem tools (`WORKSPACE_ROOT_UNAVAILABLE`); policy
  installation fails closed; re-pinning is refused when the root path is swapped.
- **Policy install result (F2)**: `secureAgent` refuses to drive an agent unless
  `installAgentPolicy` reports `secured:true`, including with
  `requireAgentPolicy:false`.
- **Deny visibility**: structured `policy deny` log lines (tool, reason, session
  prefix, policy version) with no paths or content.
- **Help**: default `/dsh-help` compacted to ~1.5k chars; full details move to
  `/dsh-help <command>`.

### Changed

- `tests/r6/regression.sh` runs the full 10-suite set; failures exit non-zero.
- Version stays `0.3.1`; `web_fetch`/`web_search` remain default-off and the tool
  allowlist is unchanged.

## [0.3.0] - 2026-11-30

Security hardening for Mattermost-originated agent execution. This release is a
plugin-level capability boundary, not an OS sandbox; see the README "Security
model" section.

### Added

- **Default-deny tool allowlist** for Mattermost agents (`agentAllowTools`).
  Unknown tools, including tools added by a future DSH release, are refused.
  The guard also blocks known host-execution tools (`bash`, `pwsh`, `write`,
  `edit`, `plugin_manager`, `subagent*`, `workflow`, DSH's host `schedule_create/edit/list/view`, MCP
  resource tools, terminal tools, `apply_patch`, …).
- **Workspace path boundary** for `read`, `read_image`, `glob`, `grep` and
  `present`: `~`/`~user` expressions, `..` segments, symlink escapes, a swapped
  workspace root and session-cwd/workspace mismatch are refused.
- **Network tools off by default.** `web_fetch`/`web_search` require an explicit
  `agentNetworkEnabled: true` opt-in.
- **Single-consumer guard** per `(stateDir, bot)` so two DSH processes cannot
  consume the same Mattermost bot; contention is fail-closed.
- **Action-server error handling**: a port conflict disables the local action
  endpoint instead of terminating the DSH host.
- **Durable inbound receipts** and write-ahead `dispatched` state: duplicates are
  suppressed, failed handlers are retried, and crash leftovers are marked
  `unknown` instead of being replayed blindly.
- **Adopted-agent hardening**: agents created by another entry (e.g. the Web UI)
  are secured before this plugin drives them; failure to install policy is
  fail-closed.
- **Initiator-bound approvals**: only the turn initiator (or an explicitly
  configured approver list) can settle a request.

### Changed

- The agent workspace defaults to `<stateDir>/workspace` instead of
  `process.cwd()`.
- `resume`/`adopted` agents are re-checked against the current policy; a changed
  policy installs a tightening guard.

### Known limitations (not fixed in 0.3.0)

- TOCTOU between the path guard and the host's file open.
- A hardlink already present inside the workspace can point at a sensitive inode.
- No network egress filtering after `agentNetworkEnabled`: no domain/IP/private
  network/redirect control. This needs host or OS capability.
- Adoption window: another entry can drive the same live agent before the first
  Mattermost message installs the policy.
- The single-consumer lock is acquired once; a leaked lock or overlapping
  restart can temporarily disable Mattermost and needs a process restart.
- Unknown/failed inbound receipts have no operator-facing notification surface.
- Plugin policies cannot loosen an already-hardened live agent (guards are
  additive).

### Not part of this release

- Gateway + constrained execution service (future architecture).
- OS-level isolation (separate UID, filesystem/network namespaces).
- Multi-instance coordination beyond the single-consumer lock.

## [0.2.0] - 2026-11-05

### Added

- **Approval Bridge**: native DSH one-shot approval requests are posted as a
  Mattermost card and settled by a reaction or a reply command through the
  `approval/request` waterfall. Fail-closed: no card, no decision, no grant.
  The card expires after a configurable timeout and every settled request is
  written to a local audit log.
- **Web-origin approval notifications**: a DSH Web approval can optionally be
  announced in Mattermost, restricted to a verified one-to-one DM. Off by
  default (`webApproval.approvers` empty).
- **Session Navigator**: `/sessions`, `/session` and `/switch` list and re-point
  the current conversation's own sessions without touching other threads, users
  or bots.
- **Multiple bots**: one plugin instance can drive several Mattermost bot
  accounts with independent tokens, sockets, state files, authorization sets and
  session namespaces. Existing single-bot deployments keep their sessions through
  a one-way legacy-key migration.
- **Deployment checks**: `deploy/preflight.sh`, `deploy/verify.sh` and an
  isolated mock-Mattermost test suite.
- **Acceptance tests** under `tests/feature/` (stub-based suites plus an isolated
  live-instance driver).

### Security

- Terminal approval cards keep a masked argument snapshot for re-rendering; the
  snapshot is never persisted or audited (O1).
- Card delivery logs distinguish success from failure at the correct point (O2).
- Delivery-failure messages are folded to one line, stripped of control
  characters and masked before logging (`oneLineError`, C.1).

### Fixed

- Clean installs now declare the runtime dependency model: `@deepseek-ai/schemastery`
  is installed by the plugin, while the six `@deepseek-ai/dsh-*` runtime packages
  are declared as host-provided peers. `pnpm-workspace.yaml` disables pnpm's
  automatic peer installation so the checkout does not create a second copy of
  the DSH runtime.
- Added `tests/feature/clean-install-smoke.sh`, which creates a temporary
  `DSH_HOME`, installs the checkout, boots DSH, and asserts the plugin activates
  with Web Approval off.

### Changed

- Package version bumped to `0.2.0`.
- `web-wiring` tests derive fixture timestamps from the current time instead of
  a fixed date, so the 24-hour TTL assertion cannot expire as wall-clock time
  advances.

### Limitations

- The live Mattermost end-to-end suite (`tests/feature/run.sh`) and the scheduler
  suite require an isolated Mattermost instance and harness; they are not part
  of the default automated run.
- The clean-install smoke test covers the default Web profile without a
  Mattermost server; real E2E still requires an isolated Mattermost instance.

## [0.1.0] - 2026-10-19

- Initial public production release: Mattermost WebSocket inbound, in-process
  DSH agent, shared GUI session, per-thread sessions, queueing/steering,
  reconnect recovery, idle eviction, default-deny authorization, bot-loop
  protection, delayed jobs and fault observability.
