# OpenFrost progress

The founder accepted `0.1.0-preview.3` for learning-layer development on 4 December 2026. The installed Linux preview can recall existing verified outcomes within a project. Skill drafting and reuse are planned. Public release still requires recovery fixes and verification on the platforms chosen for support.

This tracker uses the milestones, requirement IDs, and testing gates in
[PRD.md](PRD.md). Current build, usage, and verification commands are in the
[core preview guide](docs/openfrost-core-preview.md). Recorded test runs,
checksums, latency measurements, and rehearsal results live in the
[preview verification record](docs/openfrost-preview-verification.md).

## Milestones

| PRD milestone | Status | Exit evidence or remaining decision |
| --- | --- | --- |
| 0 · Establish the fork | Fork established | Pi v1.7.0 is pinned. The preview has a separate command and data home. Stock Pi streamed, canceled, and resumed under Windows ConPTY. Matched Linux PTY timings are recorded. |
| 1 · Prove the core | Implemented | The packaged app supports project sessions, model turns, cancellation, and recovery. The C1–C6 matrix below tracks remaining production evidence. |
| 2 · Accept the core for learning development | Accepted by founder | The founder confirmed AMD Radeon Token Factory (`DeepSeek-V4-Flash`) and `/resume` worked, approved starting L1, and removed the manual attachment and outcome-entry workflow from the core. |
| 3 · Prove project learning | L1 implemented | Fresh sessions can recall one verified outcome from the active project. L2 automatic skill drafts, L3 approved version reuse, L4 edit, disable, revert, and forget controls, and paired learning trials remain planned. |
| 4 · Switch the public default | Planned | Close all production gates, publish supported combinations and switching instructions, retain a known-good installer, and rehearse rollback before changing the default. |

## Core requirements

| ID | Verified so far | Remaining acceptance evidence |
| --- | --- | --- |
| C1 · Install and configure | Installed preview.3 on Windows and Linux. In a clean Linux fixture home, missing and rejected credentials preserved the draft and kept the fixture key out of terminal output and history. The tested Linux candidate passed an AMD Radeon Token Factory turn in a fresh preview home. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Record clean-account onboarding across the advertised platform combinations. |
| C2 · Model turns | The packaged fixture streamed a response. The tested Linux candidate saved a live AMD answer and used the restored context in a live follow-up. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Exercise direct questions and follow-ups across the advertised combinations. |
| C3 · Keyboard and terminal behavior | The tested Linux candidate passed Unicode and multiline paste, editing during resize, tmux scrollback and composer focus, plain-text status, and terminal restoration. Preview.3 passed earlier Windows resize and cancellation smoke. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Repeat current-candidate checks in the terminal emulators and platform combinations chosen for public support. |
| C4 · Save, cancel, and recover | The tested Linux candidate passed 20 forced exits at each of four applicable boundaries. Every prior acknowledged turn survived, reopening sent zero requests, and explicit retries created distinct turns. The package also passed concurrent-open rejection, cancellation, torn-tail backup, and header quarantine. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Confirm applicable integrity checks for any additional advertised combination, and add the tool-result boundary when tools are enabled. |
| C5 · Resume from project history | The founder confirmed `/resume` works. Six automated Hydrogen High visits recovered the intended conversation without replay or wrong-project history. [Automated return visits](docs/openfrost-preview-verification.md#automated-return-visit-rehearsal) | Include history discovery, archiving, and resume in the package checks for each advertised OS and terminal. |
| C6 · Control context and failures | The Linux package verified project isolation, no ambient instructions or tools, and zero requests after declining a provider switch for earlier history with a saved attachment. It showed retry guidance for provider denial, offline connection, and rate limiting, and showed a save failure for injected `ENOSPC` and `EROFS`. [Linux verification](docs/openfrost-preview-verification.md#linux-candidate-verification) | A stalled provider request remains active past the intended 30-second idle timeout. An unwritable preview home reports raw `EACCES`. Verify a timeout recovery action and actionable startup guidance for unwritable storage. |

## Production gates

These gates track public release readiness under the testing decisions in
[PRD.md](PRD.md#testing-decisions).

- [ ] **Interactive response (C3).** The tested Linux candidate met all three PRD p95 targets on Linux PTY alongside stock Pi v1.7.0. Repeat for the advertised terminal combinations. [Linux PTY latency](docs/openfrost-preview-verification.md#linux-pty-latency)
- [x] **Session integrity (C4).** The tested Linux candidate passed all 80 forced exits with zero lost acknowledged turns and zero automatic replays. Torn-record recovery, concurrent-open rejection, and injected `ENOSPC` and `EROFS` errors also passed. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance)
- [ ] **Public compatibility (C1–C6).** Linux passed clean install, live AMD use and resume, a preview.2 and preview.3 round trip, and terminal cleanup. Repeat interactive package checks for each advertised OS and terminal, including a second OS family. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance)
- [x] **Return visits (C1, C2, C5).** Hydrogen High passed six of six automated visits on the tested Linux candidate, meeting the five-of-six target with zero unresolved session loss, wrong-session history, or unusable terminal states. [Automated return visits](docs/openfrost-preview-verification.md#automated-return-visit-rehearsal)

For each automated return visit, record the build, OS and terminal, task,
whether the prior answer and relevant conversation were found unaided, and any
fallback and its reason. Use the same fields when logging a failed visit. Update
this tracker and the [preview verification record](docs/openfrost-preview-verification.md)
whenever acceptance evidence changes.

## Learning requirements

| ID | Status | Verified so far or remaining proof |
| --- | --- | --- |
| L1 · Project recall | Implemented | Fresh sessions run a bounded, read-only lookup over the canonical project's active sessions, display matching verified outcomes and source evidence before sharing, and open saved excerpts with `/recall-source`. The installed Linux L1 candidate passed the loopback test, workspace check, and 38 focused tests. [Recall workflow](docs/openfrost-core-preview.md#recall-an-earlier-result) · [L1 verification](docs/openfrost-preview-verification.md#l1-project-recall-verification) |
| L2 · Draft reusable skill | Planned | Automatically draft a skill with trigger, prerequisites, steps, verification, and provenance from a verified outcome, and show diffs for proposed updates. |
| L3 · Reuse approved version | Planned | Support one-time owner approval, apply approved skill versions on matching project requests with version disclosure, and enforce active tool permissions. |
| L4 · Edit, disable, revert, forget | Planned | Add controls to edit, disable, revert, and forget skills or outcomes, flag prerequisite mismatches, and explain retained transcripts vs. forgotten search copies. |
| Learning release gate | Planned | Run paired automated trials with learning enabled and disabled on recurring tasks before releasing the learning layer. |
