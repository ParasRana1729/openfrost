# OpenFrost — Building solo with AI tools

> **Classic OpenFrost scope:** This document applies to Classic OpenFrost on `main`. For the active Pi successor direction, see [AGENTS.md](../AGENTS.md), [PRD.md](../PRD.md), [progress.md](../progress.md), and branch `openfrost/pi-base` ([PR #68](https://github.com/ParasRana1729/openfrost/pull/68) merged).

The goal is useful personal workflows, not building a team platform. AI tools can
help implement and verify a slice; the maintainer remains responsible for scope
and release decisions.

## 1. Start with the active sources

Read these in order:

1. [AGENTS.md](../AGENTS.md): engineering and security constraints.
2. [Product one-pager](./product-one-pager.md): the promise and first three jobs.
3. [Full specification](./ai-os-project-spec.md): behavior and release gates.
4. [Solo backlog](../backlog/solo-rebuild.md): the assigned S00–S09 slice.

Then inspect current `origin/main`, relevant recent commits/PRs, and the assigned
entry's handoff. Those are shared context; do not assume another agent's private
conversation or unpushed edits are available.

**Current state: S00–S06, S08 Phase 1, and S09 (Rust Ratatui + Crossterm TUI
Control Center in `apps/tui`, replacing `apps/web`) are implemented on `main`.**
`apps/landing` is the static marketing page. S07 pre-week validation was
performed on 2026-10-26, and the owner's one-working-week evaluation remains
open. The S07 follow-up in
[PR #28](https://github.com/ParasRana1729/openfrost/pull/28) adds provider-key
redaction and NAT64 hardening; it does not complete S07. Check the solo backlog
handoffs for evidence, status, and limitations before building. S08 Phase 1 and
S09 do not close the S07 owner-use gate.

## 2. Set up and choose one slice

Start with the current assignment. S00–S06, S08 Phase 1, and S09 are complete on
`main`; S07's one-working-week owner-use gate remains open. Check the solo
backlog entry and handoffs, then confirm dependencies in the code. Both
toolchains exist: `pnpm install`, `pnpm lint`, `pnpm test`, `pnpm build`, and
`pnpm dev` for the TypeScript workspace, plus `cargo fmt`, `cargo clippy`,
`cargo test`, and `cargo build` in `apps/tui`.

Never put a real API key in `.env`, a prompt, or an issue. Provider keys are
stored only through Settings and Windows DPAPI.

Use a focused topic branch, for example `feat/s02-research-brief` or
`fix/s07-export-errors`. Check that the slice's dependencies actually work
before building on them.

## 3. Give the coding assistant a bounded assignment

```text
I am working on OpenFrost, a solo-built personal AI OS.
Read AGENTS.md and docs/ai-os-project-spec.md.

Implement only <S-ID and title> from backlog/solo-rebuild.md.
Check the actual repository state and follow the item's acceptance criteria.
Do not invent existing components beyond what the repository actually contains; check the backlog handoff.
Create only what the assigned slice needs and preserve unrelated work.

Use strict TypeScript, shared Zod contracts in packages/domain, and Vitest tests.
Keep Rust serde contracts in apps/tui/src/contracts.rs aligned when payloads change.
Use fake providers/clocks and local mock HTTP servers for automated tests; never request keys in chat.
Exercise the actual workflow and report exactly what was verified or blocked.

Make meaningful checkpoint commits and push the task branch as work progresses.
Keep the assigned backlog entry current with evidence, blockers, and handoff notes.

I authorize you to publish this task's branch, open its PR, and merge this
specific task into main once its acceptance criteria, required checks, and
configured CI pass. Prefer a merge commit to preserve useful checkpoint history.
Do not ask again to land this same scope after those conditions are met.
Do not merge incomplete work, implement another slice, force-push shared history,
change repository settings, or deploy under this authorization.
```

Replace the placeholder with the specific task before sending the assignment;
the merge authorization applies to that scope, not the whole backlog. Check the
backlog for the current assignment; S00–S06, S08 Phase 1, and S09 are
implemented on `main`, and S07's owner-use gate remains open.

## 4. Verify the implementation

Run the exact CI checks for the areas you change:

```bash
pnpm lint && pnpm test && pnpm build
```

And in `apps/tui` when changing the Rust Control Center or shared API contracts:

```bash
cargo fmt --all -- --check && cargo clippy --all-targets -- -D warnings && cargo test && cargo build
```

CI runs both suites on `windows-latest`. Never claim checks passed when they
were not run. For documentation-only work, check local links, consistency, and
contents.

Then exercise the slice's workflow: submit a task, inspect its result and
evidence, and test applicable failure, permission, cancellation, and restart
behavior. If a check cannot run, record why instead of marking it passed.

Do not paste credentials or unredacted private source content into bug reports.
An AI-generated summary is not proof that a test or real workflow was run.

## 5. Review and continue deliberately

Review the diff against the acceptance criteria and
[contribution rules](../CONTRIBUTING.md). Reference local S-IDs, not invented
GitHub issue numbers. When the assignment explicitly authorizes landing, complete
the PR and merge after the acceptance/verification gates pass; no additional human
approval is needed for that same scope. Configured CI must pass. If a gate is
blocked, leave a pushed checkpoint branch and record the reason instead of merging.

Before handing off, update the assigned backlog entry with working behavior,
important decisions, exact verification results, remaining work, and the next
step. Prefer merge commits so that useful checkpoint history is retained. Verify
the landed commit on remote `main` and report its PR and commit.

Assign the next slice only after the current one works. Capture adjacent ideas as
future work instead of silently expanding the MVP.
