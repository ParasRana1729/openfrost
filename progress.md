# OpenFrost PRD progress

**Current checkpoint** — Core preview `0.1.0-preview.3` is merged on `openfrost/pi-base`. Core promotion still depends on release-candidate verification and the real-work pilot. Project learning follows core acceptance.

This tracker uses the requirement IDs and milestones from the [OpenFrost Pi Fork PRD](PRD.md) (founder review draft, 3 December 2026). The Pi successor is developed on `openfrost/pi-base`. Preview.3 merged there at `581034539`. The preview guide records build instructions and test evidence for that checkpoint. [Core preview guide](https://github.com/ParasRana1729/openfrost/blob/5810345390c9f639766196d1f90c84895c1e6277/docs/openfrost-core-preview.md) · [PR #68](https://github.com/ParasRana1729/openfrost/pull/68)

## Milestones

| PRD milestone | Status | Exit evidence or remaining decision |
| --- | --- | --- |
| 0 · Establish the fork | Fork established, evidence pending | Pi v1.7.0 is pinned. The preview has a separate command and data home. Stock Pi streamed, canceled, and resumed under Windows ConPTY. The matched stock Pi timing run and pilot roster still need recording. |
| 1 · Prove the core | Implemented, verification ongoing | The packaged app supports project sessions, selected evidence, verified outcomes, cancellation, and recovery. The C1–C6 matrix below tracks the remaining acceptance evidence. |
| 2 · Core release candidate | In progress | A packaged preview is installed. Complete the candidate checks, run the real-work pilot, and record the founder’s decision to promote or hold. |
| 3 · Add the learning layer | Planned after core acceptance | L1 scoped recall in a fresh session, L2 automatic skill drafts from verified outcomes, L3 approved version reuse, and L4 edit, disable, revert, and forget controls. Prove recall first, then compare recurring tasks with learning enabled and disabled. |
| 4 · Switch the public default | Planned | Publish supported combinations and switching instructions, retain a rollback artifact, and decide how users will reopen or explicitly import classic data. |

## Core requirements

| ID | Verified so far | Remaining acceptance evidence |
| --- | --- | --- |
| C1 · Install, configure, and consent | Installed preview.3 on Windows and verified attachment consent, provider-switch consent, and credential error redaction. Preview.1 passed a live AMD Radeon Token Factory turn and resume. | Run current-candidate onboarding from a clean account with the pilot provider. Check missing and rejected credentials and draft retention. |
| C2 · Stream with inspectable evidence | The packaged fixture streamed a response and recorded the selected snapshot. Evidence can be opened by turn ID, including from another branch of the same session. | Validate a live diagnosis with competing explanations, an accurate citation to the supplied passage, and an explicit account of missing evidence. |
| C3 · Keyboard and terminal behavior | Preview.2 passed controlled Windows input and cancel targets. Preview.3 passed Windows resize and cancellation smoke and a Linux PTY suspension probe. | Run the complete keyboard and terminal matrix on the candidate, including mixed Unicode, multiline paste, scroll and focus during streaming, terminal restoration, and readable status without color. |
| C4 · Save, cancel, and recover | Earlier fault runs retained every previously acknowledged turn. Preview.3 verified concurrent-open rejection, canceled and interrupted status, resume without replay, torn-tail backup, and damaged-header quarantine. POSIX first-save directory flushing was fault-injected. | Repeat the full applicable integrity matrix on the candidate and verify explicit retry creates a distinct turn. The shipped preview has no tool-result boundary. |
| C5 · Resume and inspect a verified outcome | The preview can reopen by session ID and retrieve an outcome and its source after a canceled or interrupted follow-up. | Verify discovery and evidence retrieval from populated history during the real-work pilot. |
| C6 · Control context and failures | Fixture runs verified project isolation, explicit attachments, and the absence of ambient project instructions and tools. Declining a provider switch sent zero requests to the new destination. | Complete the packaged recovery-action matrix for permission denial, offline provider, rate limit, timeout, disk-full, and read-only storage. Verify in the packaged app that source control characters cannot affect the terminal. The attachment path rejects unsupported control characters. |

## Core promotion checklist

- [ ] **Interactive response.** Compare stock Pi and the release candidate on the same hardware and terminal. Preview.2 Windows p95 results were 16 ms for input, 48 ms for cancellation, and 858 ms for warm startup. PRD targets are 100 ms, 250 ms, and 2 s respectively.
- [ ] **Session integrity.** Run 20 repetitions at each applicable termination boundary on the candidate. Require zero lost acknowledged turns and zero automatic replays. Record torn-record recovery, disk-full behavior, and concurrent-open results.
- [ ] **Installation and compatibility.** Record the pilot’s exact OS, architecture, terminal, and provider. Test clean install, a real turn, resume, upgrade, rollback, and terminal cleanup for each combination that will be advertised. Existing evidence covers Windows preview.1 ↔ preview.2 rollback and basic preview.2 use on Arch Linux under WSL.
- [ ] **Upstream integration.** Rehearse a Pi update on a candidate branch, repeat the applicable release checks, and demonstrate recovery with the previous artifact.
- [ ] **Daily usefulness.** The founder and two invited users each make two return visits on real work. Require at least five of six visits to recover the prior decision and evidence unaided, with zero unresolved session loss, wrong-session evidence, or unusable terminal states. The fixture-backed trial provides rehearsal evidence.
- [ ] **Founder decision.** Record the tested candidate and the decision to promote or hold. Start L1 after core acceptance.

For each pilot visit, record the build, OS and terminal, task, whether the prior decision and exact evidence were found unaided, and any fallback and its reason. Use the same fields when logging a failed visit. Update this tracker with the artifact version and verification link whenever a requirement advances.
