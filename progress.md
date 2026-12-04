# OpenFrost progress

The founder accepted `0.1.0-preview.3` for learning-layer development on 4 December 2026. The installed Linux preview supports scoped recall, skill drafting and reuse, and owner controls. A patched Windows ConPTY build passed local rehearsals; Windows public compatibility is still open.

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
| 3 · Prove project learning | Verified on Linux | The installed preview passed L1-L4 lifecycle checks and paired learning trials, with core and recovery smoke in both modes. Two live synthetic trials also saved the correct result on the first turn with learning enabled. [Paired trial record](docs/openfrost-preview-verification.md#paired-learning-trials) |
| 4 · Switch the public default | Planned | Close all production gates, publish supported combinations and switching instructions, retain a known-good installer, and rehearse rollback before changing the default. |

## Core requirements

| ID | Verified so far | Remaining acceptance evidence |
| --- | --- | --- |
| C1 · Install and configure | Installed preview.3 on Windows and Linux. In a clean Linux fixture home, missing and rejected credentials preserved the draft and kept the fixture key out of terminal output and history. The tested Linux candidate passed an AMD Radeon Token Factory turn in a fresh preview home. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Record clean-account onboarding across the advertised platform combinations. |
| C2 · Model turns | The installed Linux candidate saved a live AMD answer and used restored context in a live follow-up. The Windows rebuild did the same with locally served Qwen after `/resume`. [Linux verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) · [Windows verification](docs/openfrost-preview-verification.md#windows-release-rehearsal) | Repeat for any additional advertised combination. |
| C3 · Keyboard and terminal behavior | The tested Linux candidate passed Unicode and multiline paste, editing during resize, tmux scrollback and composer focus, plain-text status, and terminal restoration. The patched Windows build met latency targets and restored the terminal after quit and handled failure. | On the intended Windows release artifact, verify exact multiline Unicode input, cursor, composer focus and scroll position through a 120×40 to 80×24 resize, and legibility without color. |
| C4 · Save, cancel, and recover | The tested Linux candidate passed 20 forced exits at each of four applicable boundaries. Every prior acknowledged turn survived, reopening sent zero requests, and explicit retries created distinct turns. The package also passed concurrent-open rejection, cancellation, torn-tail backup, and header quarantine. [Production verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) | Confirm applicable integrity checks for any additional advertised combination, and add the tool-result boundary when tools are enabled. |
| C5 · Resume from project history | The founder confirmed `/resume` works. Six automated Hydrogen High visits recovered the intended conversation without replay or wrong-project history. [Automated return visits](docs/openfrost-preview-verification.md#automated-return-visit-rehearsal) | Include history discovery, archiving, and resume in the package checks for each advertised OS and terminal. |
| C6 · Control context and failures | The Linux package verified project isolation, no ambient instructions or tools, provider-switch consent, provider failure guidance, and save failures for injected `ENOSPC` and `EROFS`. The packaged recovery scenario verified the 30-second timeout, retry with the retained draft, and startup guidance for an unwritable preview home. [Linux verification](docs/openfrost-preview-verification.md#linux-candidate-verification) · [Package scenarios](docs/openfrost-core-preview.md#verify-the-package) | Repeat applicable package checks for each advertised platform and terminal. |

## Production gates

These gates track public release readiness under the testing decisions in
[PRD.md](PRD.md#testing-decisions).

- [ ] **Interactive response (C3).** The tested Linux candidate and local Windows rebuild met all three PRD p95 targets. Windows release verification still needs the input, resize and no-color checks listed above. [Linux PTY latency](docs/openfrost-preview-verification.md#linux-pty-latency) · [Windows ConPTY latency](docs/openfrost-preview-verification.md#windows-release-rehearsal)
- [x] **Session integrity (C4).** The tested Linux candidate and the local Windows rebuild with the lock-owner fix each passed all 80 forced exits with zero lost acknowledged turns and zero automatic replays. Torn-record recovery, concurrent-open rejection, and injected `ENOSPC` and `EROFS` errors also passed. [Linux verification](docs/openfrost-preview-verification.md#production-checks-after-core-acceptance) · [Windows verification](docs/openfrost-preview-verification.md#windows-release-rehearsal)
- [ ] **Public compatibility (C1–C6).** The original Windows installer failed crash recovery. The patched local and [PR CI](https://github.com/ParasRana1729/openfrost/actions/runs/47355128157) tarballs have the same SHA-256 (`334749b6…8fa1`). Local ConPTY checks passed live Qwen save/resume, latency, crash and storage recovery, rollback and terminal cleanup. CI passed all eight installed smoke scenarios; it skipped the opt-in release rehearsal. Keep Windows acceptance open until the intended release artifact passes that rehearsal and the outstanding C3 checks above. [Artifact and host record](docs/openfrost-preview-verification.md#windows-release-rehearsal)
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
| L2 · Draft reusable skill | Verified on Linux | An existing verified outcome produced one reviewable draft with its source and procedure. Reprocessing preserved a single draft. An update showed its diff before review. |
| L3 · Reuse approved version | Verified on Linux | Matching requests offered the approved version and model destination before dispatch. Declined drafts stayed inactive, and the preview granted zero tools. |
| L4 · Edit, disable, revert, forget | Verified on Linux | Owner actions persisted across relaunch. Changed prerequisites required confirmation. A disabled version stayed out of reuse, and forgetting kept the transcript while removing the chosen procedure or outcome from retrieval. |
| Paired learning trials | Verified on Linux | The scripted comparison saved all eight final answers. Three active skills removed one repeated explanation each. Both live enabled arms were correct first time, and both live disabled arms were correct after one explanation. Public compatibility remains tracked separately. [Paired trial record](docs/openfrost-preview-verification.md#paired-learning-trials) |
