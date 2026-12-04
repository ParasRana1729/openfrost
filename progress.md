# OpenFrost PRD progress

**Current checkpoint** — The founder accepted core preview `0.1.0-preview.3` for learning-layer development on 4 December 2026 after confirming AMD Radeon Token Factory with `DeepSeek-V4-Flash` and `/resume` worked. The pilot and remaining production-readiness checks are open.

This tracker uses the requirement IDs and milestones from the [OpenFrost Pi Fork PRD](PRD.md) (founder review draft, 3 December 2026). Preview.3 merged at `581034539`. The preview guide records build instructions and test evidence for that checkpoint. [Core preview guide](docs/openfrost-core-preview.md) · [PR #68](https://github.com/ParasRana1729/openfrost/pull/68)

## Milestones

| PRD milestone | Status | Exit evidence or remaining decision |
| --- | --- | --- |
| 0 · Establish the fork | Fork established, pilot roster pending | Pi v1.7.0 is pinned. The preview has a separate command and data home. Stock Pi streamed, canceled, and resumed under Windows ConPTY. Matched Linux PTY timings are recorded. |
| 1 · Prove the core | Implemented | The packaged app supports project sessions, model turns, cancellation, and recovery. The C1–C6 matrix below tracks remaining production evidence. |
| 2 · Core release candidate | Accepted by founder | The founder confirmed the installed model and session picker worked and approved starting the learning layer. |
| 3 · Add the learning layer | L1 implemented | Fresh sessions can recall one verified outcome from the active project. L2 automatic skill drafts, L3 approved version reuse, L4 edit, disable, revert, and forget controls, and paired real-work trials remain planned. |
| 4 · Switch the public default | Planned | Publish supported combinations and switching instructions, retain a rollback artifact, and rehearse the rollback. |

## Core requirements

| ID | Verified so far | Remaining acceptance evidence |
| --- | --- | --- |
| C1 · Install and configure | Installed preview.3 on Windows and Linux. In a clean Linux fixture home, missing and rejected credentials preserved the draft and kept the fixture key out of terminal output and history. The current installed Linux candidate passed an AMD Radeon Token Factory turn in a fresh preview home. [Production verification](docs/openfrost-core-preview.md#production-checks-after-core-acceptance) | Record clean-account onboarding across the advertised platform combinations. |
| C2 · Model turns | The packaged fixture streamed a response. The current candidate saved a live AMD answer and used the restored context in a live follow-up. [Production verification](docs/openfrost-core-preview.md#production-checks-after-core-acceptance) | Exercise direct questions and follow-ups across the advertised combinations. |
| C3 · Keyboard and terminal behavior | The current Linux candidate passed Unicode and multiline paste, editing during resize, tmux scrollback and composer focus, plain-text status, and terminal restoration. Preview.3 passed earlier Windows resize and cancellation smoke. [Production verification](docs/openfrost-core-preview.md#production-checks-after-core-acceptance) | Repeat the current-candidate checks in the terminal emulators and platform combinations chosen for public support. |
| C4 · Save, cancel, and recover | The current Linux candidate passed 20 forced exits at each of four applicable boundaries. Every prior acknowledged turn survived, reopening sent zero requests, and explicit retries created distinct turns. The package also passed concurrent-open rejection, cancellation, torn-tail backup, and header quarantine. [Production verification](docs/openfrost-core-preview.md#production-checks-after-core-acceptance) | Confirm applicable integrity checks for any additional advertised combination. The shipped preview has no tool-result boundary. |
| C5 · Resume from project history | The founder confirmed `/resume` works. Six automated Hydrogen High visits recovered the intended conversation without replay or wrong-project history. [Automated rehearsal](docs/openfrost-core-preview.md#automated-return-visit-rehearsal) | Record history discovery and resume results from the founder and two invited users on real work. |
| C6 · Control context and failures | The Linux package verified project isolation, no ambient instructions or tools, and zero requests after declining a provider switch for earlier history with a saved attachment. It showed retry guidance for provider denial, offline connection, and rate limiting, and showed a save failure for injected `ENOSPC` and `EROFS`. [Linux verification](docs/openfrost-core-preview.md#linux-candidate-verification) | A stalled provider request remains active past the intended 30-second idle timeout. An unwritable preview home reports raw `EACCES`. Verify a timeout recovery action and actionable startup guidance for unwritable storage. |

## Acceptance and production-readiness checklist

- [ ] **Interactive response.** The candidate met all three PRD p95 targets on Linux PTY alongside stock Pi v1.7.0. Repeat for the advertised terminal combinations. [Linux PTY latency](docs/openfrost-core-preview.md#linux-pty-latency)
- [x] **Session integrity.** The current installed Linux candidate passed all 80 forced exits with zero lost acknowledged turns and zero automatic replays. Torn-record recovery, concurrent-open rejection, and an injected disk-full error also passed. [Production verification](docs/openfrost-core-preview.md#production-checks-after-core-acceptance)
- [ ] **Installation and compatibility.** Linux passed clean install, live AMD use and resume, a preview.2 ↔ preview.3 round trip, and terminal cleanup. Record the pilot setup and repeat interactive package checks for each advertised OS and terminal. [Production verification](docs/openfrost-core-preview.md#production-checks-after-core-acceptance)
- [ ] **Daily usefulness.** Hydrogen High passed six of six automated visits. The founder and two invited users each make two return visits on real work. Require at least five of six visits to recover the prior answer and relevant conversation unaided, with zero unresolved session loss, wrong-session history, or unusable terminal states. [Automated rehearsal](docs/openfrost-core-preview.md#automated-return-visit-rehearsal)
- [x] **Founder decision.** Accepted preview.3 as the basis for L1 on 4 December 2026. The founder confirmed that AMD Token Factory and `/resume` worked and chose to remove the manual attachment and outcome workflow from the core.

For each pilot visit, record the build, OS and terminal, task, whether the prior answer and relevant conversation were found unaided, and any fallback and its reason. Use the same fields when logging a failed visit. Update this tracker with the artifact version and verification link whenever a requirement advances.

## L1 project recall

A normal prompt triggers a bounded, read-only lookup over the canonical project's active sessions. A result links an existing user-confirmed outcome to its saved turn, assistant answer, and matching source fingerprint. The dialog shows the result and model destination before sharing. The source command opens the original stored excerpt. [Recall workflow](docs/openfrost-core-preview.md#recall-an-earlier-result)

The installed Linux L1 candidate passed the loopback test. Two fresh sessions with the same `ERR_POOL_EXHAUSTED` prompt surfaced different verified fixes in their respective projects and opened the saved evidence. The fixture verified Escape, sending without recall, repeat prompts, provider-switch consent, and zero replay or history changes from the lookup. The previous preview reopened an L1 session and carried on without sending the recalled details. The workspace check and 38 focused tests passed.
