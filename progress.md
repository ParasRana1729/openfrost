# OpenFrost PRD progress

**Current checkpoint** — The founder accepted core preview `0.1.0-preview.3` for learning-layer development on 4 December 2026 after confirming AMD Radeon Token Factory with `DeepSeek-V4-Flash` and `/resume` worked. The pilot and remaining production-readiness checks are open.

This tracker uses the requirement IDs and milestones from the [OpenFrost Pi Fork PRD](PRD.md) (founder review draft, 3 December 2026). Preview.3 merged at `581034539`. The preview guide records build instructions and test evidence for that checkpoint. [Core preview guide](docs/openfrost-core-preview.md) · [PR #68](https://github.com/ParasRana1729/openfrost/pull/68)

## Milestones

| PRD milestone | Status | Exit evidence or remaining decision |
| --- | --- | --- |
| 0 · Establish the fork | Fork established, evidence pending | Pi v1.7.0 is pinned. The preview has a separate command and data home. Stock Pi streamed, canceled, and resumed under Windows ConPTY. The matched stock Pi timing run and pilot roster still need recording. |
| 1 · Prove the core | Implemented | The packaged app supports project sessions, model turns, cancellation, and recovery. The C1–C6 matrix below tracks remaining production evidence. |
| 2 · Core release candidate | Accepted by founder | The founder confirmed the installed model and session picker worked and approved starting the learning layer. |
| 3 · Add the learning layer | Ready to start L1 | L1 scoped recall in a fresh session, L2 automatic skill drafts from verified outcomes, L3 approved version reuse, and L4 edit, disable, revert, and forget controls. Prove recall first, then compare recurring tasks with learning enabled and disabled. |
| 4 · Switch the public default | Planned | Publish supported combinations and switching instructions, retain a rollback artifact, and rehearse the rollback. |

## Core requirements

| ID | Verified so far | Remaining acceptance evidence |
| --- | --- | --- |
| C1 · Install and configure | Installed preview.3 on Windows and Linux. In a clean Linux fixture home, missing and rejected credentials preserved the draft and kept the fixture key out of terminal output and history. The founder confirmed AMD Radeon Token Factory worked on the installed Linux preview. [Linux verification](docs/openfrost-core-preview.md#linux-candidate-verification) | Record clean-account onboarding across the advertised platform combinations. |
| C2 · Model turns | The packaged fixture streamed a response. The founder confirmed live use of the AMD model. | Exercise direct questions and follow-ups across the advertised combinations. |
| C3 · Keyboard and terminal behavior | Preview.2 passed controlled Windows input and cancel targets. Preview.3 passed Windows resize and cancellation smoke and a Linux PTY suspension probe. | Run the complete keyboard and terminal matrix on the candidate, including mixed Unicode, multiline paste, scroll and focus during streaming, terminal restoration, and readable status without color. |
| C4 · Save, cancel, and recover | The installed Linux preview.3 passed 20 forced exits at each of four applicable boundaries. Every prior acknowledged turn survived, reopening sent zero requests, and explicit retries created distinct turns. The package also passed concurrent-open rejection, cancellation, torn-tail backup, and header quarantine. [Linux verification](docs/openfrost-core-preview.md#linux-candidate-verification) | Confirm applicable integrity checks for any additional advertised combination. The shipped preview has no tool-result boundary. |
| C5 · Resume from project history | The founder confirmed `/resume` works on the installed preview. The package also resumes by session ID after cancellation and interruption. | Record history discovery and resume results in the real-work pilot. |
| C6 · Control context and failures | The Linux package verified project isolation, no ambient instructions or tools, and zero requests after declining a provider switch for earlier history with a saved attachment. It showed retry guidance for provider denial, offline connection, and rate limiting, and showed a save failure for injected `ENOSPC` and `EROFS`. [Linux verification](docs/openfrost-core-preview.md#linux-candidate-verification) | A stalled provider request remains active past the intended 30-second idle timeout. An unwritable preview home reports raw `EACCES`. Verify a timeout recovery action and actionable startup guidance for unwritable storage. |

## Acceptance and production-readiness checklist

- [ ] **Interactive response.** Compare stock Pi and the release candidate on the same hardware and terminal. Preview.2 Windows p95 results were 16 ms for input, 48 ms for cancellation, and 858 ms for warm startup. PRD targets are 100 ms, 250 ms, and 2 s respectively.
- [x] **Session integrity.** The installed Linux preview.3 passed all 80 forced exits with zero lost acknowledged turns and zero automatic replays. Torn-record recovery, concurrent-open rejection, and an injected disk-full error also passed. [Linux verification](docs/openfrost-core-preview.md#linux-candidate-verification)
- [ ] **Installation and compatibility.** Record the pilot’s exact OS, architecture, terminal, and provider. Test clean install, a real turn, resume, upgrade, rollback, and terminal cleanup for each combination that will be advertised. Existing evidence covers Windows preview.1 ↔ preview.2 rollback and basic preview.2 use on Arch Linux under WSL.
- [ ] **Upstream integration.** Rehearse a Pi update on a candidate branch, repeat the applicable release checks, and demonstrate recovery with the previous artifact.
- [ ] **Daily usefulness.** The founder and two invited users each make two return visits on real work. Require at least five of six visits to recover the prior answer and relevant conversation unaided, with zero unresolved session loss, wrong-session history, or unusable terminal states. The fixture-backed trial provides rehearsal evidence.
- [x] **Founder decision.** Accepted preview.3 as the basis for L1 on 4 December 2026. The founder confirmed that AMD Token Factory and `/resume` worked and chose to remove the manual attachment and outcome workflow from the core.

For each pilot visit, record the build, OS and terminal, task, whether the prior answer and relevant conversation were found unaided, and any fallback and its reason. Use the same fields when logging a failed visit. Update this tracker with the artifact version and verification link whenever a requirement advances.

## L1 preparation

After core acceptance, use the fresh prompt for a bounded, read-only lookup in the canonical project's active session files. A recall result must join a user-confirmed outcome to its saved turn, assistant answer, and matching source fingerprint. Show the originating session, turn, and evidence label. Open the stored snapshot by session and turn so the evidence stays available after the original attachment changes. If recalled context is sent to a model, show the selected outcomes and model destination for approval and apply history-sharing consent on later provider changes.

Test the installed command with a temporary data home and a loopback provider. Seed verified outcomes for `ERR_POOL_EXHAUSTED` in two projects. In Alpha, close leaked test handles. In Beta, restore the worker database pool size. Record different source snapshots under the same filename and record both digests. Add failed and interrupted attempts with the same symptom. Use the same prompt in a fresh session in each project, then repeat with learning disabled.

Each fresh session should surface only its project's verified fix and provenance. The evidence action should return the original excerpt and fingerprint. Historical attempts should retain their status and original session bytes. The loopback provider should observe zero requests on launch or resume and exactly one request for the fresh prompt after any required consent. Declining consent should preserve the draft and send zero requests.
