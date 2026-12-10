# OpenFrost progress

The founder accepted `0.1.0-preview.3` for learning-layer development on 4 December 2026. OpenFrost 0.1.0 adds local recording of verified outcomes. The public release target is Linux x86_64 with an interactive PTY or tmux and Node 26.13.1. [Install and rollback](docs/openfrost-release.md)

This tracker uses the milestones, requirement IDs, and testing gates in
[PRD.md](PRD.md). Current build, usage, and verification commands are in the
[core preview guide](docs/openfrost-core-preview.md). Recorded test runs,
checksums, latency measurements, and rehearsal results live in the
[preview verification record](docs/openfrost-preview-verification.md).

## Milestones

| PRD milestone | Status | Exit evidence or remaining decision |
| --- | --- | --- |
| 0 · Establish the preview | Complete | The preview has a dedicated command and data home. The original runtime baseline streamed, canceled, and resumed under Windows ConPTY. Matched Linux PTY timings are recorded. |
| 1 · Prove the core | Implemented | The packaged app supports project sessions, model turns, cancellation, and recovery. The C1–C6 matrix below tracks remaining production evidence. |
| 2 · Accept the core for learning development | Accepted by founder | The founder confirmed AMD Radeon Token Factory (`DeepSeek-V4-Flash`) and `/resume` worked, approved starting L1, and removed the manual attachment and outcome-entry workflow from the core. |
| 3 · Prove project learning | Verified on Linux | The installed preview passed L1-L4 lifecycle checks and paired learning trials, with core and recovery smoke in both modes. Two live synthetic trials also saved the correct result on the first turn with learning enabled. [Paired trial record](docs/openfrost-preview-verification.md#paired-learning-trials) |
| 4 · Switch the public default | Linux 0.1.0 | GitHub Releases is the default install path. The same-prefix rollback was rehearsed with the retained preview.2 tarball. [0.1.0 release](https://github.com/ParasRana1729/openfrost/releases/tag/openfrost-v0.1.0) |

## Core requirements

| ID | Verified so far | Remaining acceptance evidence |
| --- | --- | --- |
| C1 · Install and configure | Installed preview.3 on Windows and Linux. In a clean Linux fixture home, missing and rejected credentials preserved the draft and kept the fixture key out of terminal output and history. The tested Linux candidate passed an AMD Radeon Token Factory turn in a fresh preview home. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Record clean-account onboarding across the advertised platform combinations. |
| C2 · Model turns | The installed Linux candidate saved a live AMD answer and used restored context in a live follow-up. The Windows rebuild did the same with locally served Qwen after `/resume`. [Linux verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) · [Windows verification](docs/openfrost-preview-verification.md#windows-release-rehearsal) | Repeat for any additional advertised combination. |
| C3 · Keyboard and terminal behavior | The tested Linux candidate passed Unicode and multiline paste, editing during resize, tmux scrollback and composer focus, plain-text status, and terminal restoration. OpenFrost 0.1.0 met all three Linux PTY latency targets. | Repeat on any additional advertised platform. |
| C4 · Save, cancel, and recover | The tested Linux candidate passed 20 forced exits at each of four applicable boundaries. Every prior acknowledged turn survived, reopening sent zero requests, and explicit retries created distinct turns. The package also passed concurrent-open rejection, cancellation, torn-tail backup, and header quarantine. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Confirm applicable integrity checks for any additional advertised combination, and add the tool-result boundary when tools are enabled. |
| C5 · Resume from project history | The founder confirmed `/resume` works. Six automated Hydrogen High visits recovered the intended conversation without replay or wrong-project history. [Automated return visits](docs/openfrost-preview-verification.md#automated-return-visit-rehearsal) | Include history discovery, archiving, and resume in the package checks for each advertised OS and terminal. |
| C6 · Control context and failures | The Linux package verified project isolation, no ambient instructions or tools, provider-switch consent, provider failure guidance, and save failures for injected `ENOSPC` and `EROFS`. The packaged recovery scenario verified the 30-second timeout, retry with the retained draft, and startup guidance for an unwritable preview home. [Linux verification](docs/openfrost-preview-verification.md#linux-candidate-verification) · [Package scenarios](docs/openfrost-core-preview.md#verify-the-package) | Repeat applicable package checks for each advertised platform and terminal. |

## Production gates

These gates apply to the supported OpenFrost 0.1.0 Linux configuration.
[Testing decisions](PRD.md#testing-decisions) · [Release verification](docs/openfrost-preview-verification.md#openfrost-010-linux-release)

- [x] **Interactive response (C3).** OpenFrost 0.1.0 passed all three PTY latency targets. The tmux check preserved a Unicode draft through resize and scrollback and restored terminal settings after exit and a handled startup failure.
- [x] **Session integrity (C4).** OpenFrost 0.1.0 passed all 80 forced exits and both injected storage errors, with zero lost acknowledged turns or automatic replays.
- [x] **Public compatibility (C1–C6).** The Linux release candidate installed into an empty prefix, passed a live AMD turn and `/resume`, and passed the same-prefix preview.2 upgrade and rollback rehearsal.
- [x] **Return visits (C1, C2, C5).** OpenFrost 0.1.0 passed six of six automated visits with zero unresolved session loss, wrong-session history, or unusable terminal states.

Windows ConPTY evidence remains in the
[verification record](docs/openfrost-preview-verification.md#windows-release-rehearsal).
Windows is outside the 0.1.0 public support scope.

For each automated return visit, record the build, OS and terminal, task,
whether the prior answer and relevant conversation were found unaided, and any
fallback and its reason. Use the same fields when logging a failed visit. Update
this tracker and the [preview verification record](docs/openfrost-preview-verification.md)
whenever acceptance evidence changes.

## Learning requirements

| ID | Status | Verified so far or remaining proof |
| --- | --- | --- |
| L1 · Project recall | Implemented | Fresh sessions run a bounded, read-only lookup over the canonical project's active sessions, display matching verified outcomes and source evidence before sharing, and open saved excerpts with `/recall-source`. The installed Linux L1 candidate passed the loopback test, workspace check, and 38 focused tests. [Recall workflow](docs/openfrost-core-preview.md#recall-an-earlier-result) · [L1 verification](docs/openfrost-preview-verification.md#l1-project-recall-verification) |
| L1 · Record a verified outcome | Verified on Linux | `/verify-outcome` records a confirmed result and its evidence against the last saved turn. The installed smoke recovered the record and draft after restart, verified consent before reuse, and preserved the record across rollback. [Recording workflow](docs/openfrost-core-preview.md#record-a-result-you-verified) |
| L2 · Draft reusable skill | Verified on Linux | An existing verified outcome produced one reviewable draft with its source and procedure. Reprocessing preserved a single draft. An update showed its diff before review. |
| L3 · Reuse approved version | Verified on Linux | Matching requests offered the approved version and model destination before dispatch. Declined drafts stayed inactive, and the preview granted zero tools. |
| L4 · Edit, disable, revert, forget | Verified on Linux | Owner actions persisted across relaunch. Changed prerequisites required confirmation. A disabled version stayed out of reuse, and forgetting kept the transcript while removing the chosen procedure or outcome from retrieval. |
| Paired learning trials | Verified on Linux | The scripted comparison saved all eight final answers. Three active skills removed one repeated explanation each. Both live enabled arms were correct first time, and both live disabled arms were correct after one explanation. Public compatibility remains tracked separately. [Paired trial record](docs/openfrost-preview-verification.md#paired-learning-trials) |

## Linux project jobs

The packaged jobs candidate passed the priority comparison, terminal detach
and reopen, worker interruption, storage failure, and create-only publication
checks. The tmux demo and a live synthetic report review also saved approved
feedback. [Demo](docs/openfrost-core-preview.md#review-reports-with-jobs-on-linux) · [Rehearsal results](docs/openfrost-preview-verification.md#linux-project-jobs-rehearsal)
