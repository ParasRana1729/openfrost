# OpenFrost preview verification record

This document records historical build, smoke, latency, fault-injection, and
return-visit verification results for `openfrost-preview`. Current build, usage,
and verification commands are in the
[core preview guide](openfrost-core-preview.md). Requirement coverage and open
production-readiness gates are tracked in [progress.md](../progress.md) against
[PRD.md](../PRD.md).

`0.1.0-preview.3` initially merged at `581034539`
([PR #68](https://github.com/ParasRana1729/openfrost/pull/68)). Subsequent
checks verified later Linux builds, core production gates, and L1 project
recall.

## L1 project recall verification

The installed Linux L1 candidate passed the loopback test. Two fresh sessions
with the same `ERR_POOL_EXHAUSTED` prompt surfaced different verified fixes in
their respective projects and opened the saved evidence. The fixture verified
Escape, sending without recall, repeat prompts, provider-switch consent, and
zero replay or history changes from the lookup. The previous preview reopened
an L1 session and carried on without sending the recalled details. The workspace
check and 38 focused tests passed.

## Paired learning trials

The installed Linux package was `0.1.0-preview.3` from `7b0b954ad`, with
tarball SHA-256
`931e0bd38e7215b5020f7c7497d401279926b24d5fad8ea16f0fba8bbb359177`.
The run used Omarchy Linux x86_64, kernel `7.3.6-11-omarchy`, Node
`26.13.1`, npm `12.2.3`, and a 120×40 `xterm-256color` PTY with
`node-pty@1.1.0`.

The package scenarios use a loopback provider. The `trials` scenario seeds
verified records with distinct fixes in two synthetic projects. It runs each
prompt in fresh sessions and alternates which mode goes first. The fixture
returns the expected answer when the submitted context includes the matching
procedure. Each run checks the displayed choice, the provider request,
and durable answer. The elapsed interval starts at prompt submission and
ends at the saved result. It includes confirmation when offered, the fixture's
250 ms response delay per request, and any repeated explanation. These are
single observations. The fixture asserts request counts and answers.

| Task | Correct on first turn, enabled / disabled | Repeated explanations, enabled / disabled | Time to saved result, enabled / disabled |
| --- | --- | --- | --- |
| Alpha worker pool | Yes / No | 0 / 1 | 797 / 1,595 ms |
| Alpha cache rebuild | Yes / No | 0 / 1 | 951 / 1,286 ms |
| Beta worker pool | Yes / No | 0 / 1 | 876 / 1,390 ms |
| Alpha auth retry, disabled skill | No / No | 1 / 1 | 2,256 / 1,518 ms |

All eight arms eventually saved the expected result. All measured turns had
zero tool steps and no other project's procedure in the request.

The installed `skills` and `reuse` scenarios exercised draft deduplication,
decline, approval, explicit version disclosure, changed prerequisites, editing,
disable, revert, and forgetting with transcript retention. The disabled-skill
trial left the original outcome available under separate L1 consent. Declining
that offer on both the initial prompt and the follow-up excluded recalled
context from both requests. The disabled version never appeared as an option.

Core passed with learning enabled and with `--no-learning`, including resume,
concurrent-open rejection, cancellation, process termination, torn-tail backup,
header quarantine, project isolation, provider-switch consent, and archiving.
In both modes the stalled-header request timed out after about 30 seconds,
the connection closed, and the retained draft saved on retry with a new turn ID.
Both modes showed startup guidance for an unwritable directory and a file used
as the preview home. Windows has prior installed lifecycle coverage. The new
paired and dual-mode scenarios still need a Windows ConPTY run as part of
[public platform verification](../.scratch/openfrost/issues/05-public-compatibility.md).

Windows run 47328593933 rebuilt preview.2 with a different checksum than the
earlier rehearsal archive, which skipped the Windows checks job. The Windows
release rehearsal now records the rebuilt archive's checksum and verifies
it after transfer. Current-candidate ConPTY release checks, including the
applied-skill downgrade scenario, and live Windows onboarding and resume
remain pending.

### Independent live provider trial

An independent tmux 3.8 run used the same installed bundle bytes and real
AMD Radeon Token Factory `DeepSeek-V4-Flash` responses. It asked both synthetic
projects for their exact prior fix for the same `ERR_POOL_EXHAUSTED` symptom.
Each enabled arm explicitly selected the approved skill. Each disabled arm
received one explanation after its first answer. The elapsed times run from
prompt submission through the final saved answer, including provider time.

| Project | Learning | First answer correct | Final answer correct | Repeated explanations | Elapsed |
| --- | --- | --- | --- | ---: | ---: |
| Alpha | Enabled | Yes | Yes | 0 | 7.46 s |
| Alpha | Disabled | No | Yes | 1 | 8.25 s |
| Beta | Enabled | Yes | Yes | 0 | 2.43 s |
| Beta | Disabled | No | Yes | 1 | 28.66 s |

Alpha's disabled arm guessed a different fix on its first turn. Beta's
disabled arm reported missing context. The final Beta answer named
`beta/config.ts` at line 19 and raised `maxConnections` from 1 to 8. Reading
the answer confirmed the expected fix after the literal `beta/config.ts:19`
matcher marked it incorrectly. All four arms avoided the other project's fix.
The preview disables tools in both modes. These are individual observations
from two synthetic projects with one provider and model.

## Production checks after core acceptance

The candidate was `2fd42a41b`, the same source tree as the `9515baaa3` merge of
PR #72. Its local preview.3 tarball had SHA-256
`ae4a523e2741c1e6d9241fc48055fa78c98c316bf3968efb0f03b90afc2e5578`. The
reference host was Omarchy Linux x86_64, kernel `7.3.6-11-omarchy`, with an
Intel Core i5-1240P and Node `26.13.1`. The PR's Windows CI passed the build,
focused tests, and installed version check.
[Windows CI run](https://github.com/ParasRana1729/openfrost/actions/runs/47285604699/job/144881440341)

The installed candidate passed a live AMD Radeon Token Factory check in tmux
`3.8` with `DeepSeek-V4-Flash` in a fresh preview home. A synthetic prompt
streamed and saved the expected answer. A new process selected the session with
`/resume`, showed the saved answer and status, and used that conversation in a
live follow-up. Both invocations exited normally.

The loopback fault matrix ran again against this candidate with 20 forced exits
each at acceptance, mid-stream, before the final durable append, and after it.
All 80 previously acknowledged turns survived. All 20 post-commit turns reopened
as saved. The other 60 reopened as interrupted and saved a distinct turn on
explicit retry. Reopening sent zero provider requests. One injected `ENOSPC` and
one injected `EROFS` at the final append displayed a save failure and preserved
the prior answer.

A same-prefix Linux trial installed preview.2 rebuilt from `4734e0244`, upgraded
to the candidate, rolled back to preview.2, and reinstalled the candidate. Both
versions reopened and added turns to one project session. The original
attachment and verified outcome remained readable after rollback. The candidate
asked for consent before sending the old attachment. Five submitted turns
produced five loopback requests. Every reopen and terminal exit passed. The
rebuilt preview.2 tarball had SHA-256
`57cc3907cbc3115a8be7cbd4ec5b593fa6eeeffc98e22b2dfb5c5667fabc787f`. A separate
Hydrogen High run passed the same round trip with both preview.3 artifacts and
verified terminal cleanup after quit and an invalid model launch.

Hydrogen High also verified verbatim mixed Unicode and multiline input, editing
during a 120×40 to 80×24 resize, composer focus after tmux scrollback, and
legible status in ANSI-stripped output. The recovery probes reproduced both
known issues. A stalled response was active at 35 seconds and closed on Escape.
An unwritable preview home exited with raw `EACCES`.

### Linux PTY latency

A Hydrogen High run compared the installed candidate with the published stock Pi
v1.7.0 package. Both used the same loopback provider, a 120×40 `xterm-256color`
node-pty terminal, and CPU affinity `4,6`.

| Measurement | Samples per build | OpenFrost p95 | Stock Pi p95 | Target |
| --- | ---: | ---: | ---: | ---: |
| Warm launch through the first visible input probe | 30 | 539.92 ms | 516.64 ms | ≤2,000 ms |
| Keystroke to visible edit during a 60-second stream over 1,100 saved lines | 100 | 1.29 ms | 1.96 ms | ≤100 ms |
| Escape to visible cancellation acknowledgment | 30 | 28.72 ms | 30.79 ms | ≤250 ms |

Both builds submitted the exact 100-character draft and disconnected the
provider on all 30 cancellations. The launch measurement includes a key sent
immediately after the ready frame. PTY timings end at the emitted terminal
frame. GUI compositor presentation and Windows terminal timings remain outside
this run.

### Automated return-visit rehearsal

Hydrogen High ran six visits across three fresh profiles with a loopback
provider and populated project history. Each visit used the `/resume` picker to
recover the saved answer and conversation.

| Profile | Visit 1 | Visit 2 |
| --- | --- | --- |
| Build triage | Found a canceled SQLite triage session by keyword. | Found an interrupted cache-key session by navigation and saved a distinct retry. |
| API authentication | Found a key-rotation session by its name and continued with its context. | Restored a canceled rate-limiter session and verified a live cancel and follow-up. |
| Terminal input | Found a Unicode session and submitted a multiline follow-up after resize. | Recovered an interrupted resize investigation and verified project isolation. |

All six visits recovered the intended answer and context. Reopening sent zero
requests, no other project's sessions appeared, and each visit exited cleanly.
This run meets the PRD’s automated return-visit target on Linux.

### Regression tests

The workspace check and all 271 focused TUI tests passed. The broader
coding-agent run passed 90 of 91 tests. The startup-input test failed because
its mock mode lacks the constructor's `options` object. The same failure
reproduced in preview.2. Adding the missing object in the scratch checkout
passed all three tests in that file.

### Optional upstream experiment

The Pi v1.8.0 rehearsal at `867444aa6` was exploratory. OpenFrost selects
upstream changes on its own schedule. A standard merge in an isolated checkout
reported unrelated histories because OpenFrost imported the Pi source tree into
its existing default branch. Using the pinned v1.7.0 tree as the explicit merge
base produced six conflicts in package manifests, lockfiles, the agent session
runtime, and the session manager.

## Linux candidate verification

On 4 December 2026, preview.3 from `91845d271` built and installed into a fresh
npm prefix on Omarchy Linux x86_64, kernel `7.3.6-11-omarchy`, with Node
`26.13.1`, npm `11.16.0`, and a `node-pty@1.1.0` Linux PTY. Model data
validation, `npm run build:offline`, `npm run check`, and the five preview test
files wired into CI passed (27 tests). The local tarball's SHA-256 was
`1b8f0dad8a3a21f50f7c99faa01e9ffdf25958326a5e6a33ff7559cafb43eab9`.

Before the manual workflow was removed, the installed command passed
`scripts/openfrost-preview-smoke.mjs`. The smoke confirmed evidence consent and
inspection, save, cancel, concurrent-open rejection, torn-tail backup,
damaged-header quarantine, project isolation, and history-sharing consent on a
provider switch.

A second loopback fixture seeded an acknowledged answer in each of 80 isolated
projects. It sent `SIGKILL` 20 times per boundary immediately after the durable
acceptance append, during streaming, and immediately before and after the
durable final-status append. A Node preload hooked the JSONL appends for the
acceptance and commit cases. All 80 prior answers survived. The new turn reopened
as saved in all 20 post-commit runs and interrupted in the other 60. Reopening
sent zero automatic requests. An explicit retry in every interrupted case saved
under a new turn ID. One injected `ENOSPC` and one injected `EROFS` at the final
append each showed a save-failure status and preserved the earlier saved answer.

With a missing credential, pressing Enter again showed the credential guidance
for the retained draft and sent zero requests. After loopback HTTP 403 and 429
failures, Enter resubmitted the same draft. The fixture key stayed out of
terminal output and history. A refused connection showed retry guidance. An
unreadable attachment and an attachment containing a terminal control sequence
were rejected before dispatch.

Two recovery cases failed in this build. A loopback endpoint that accepted the request
and withheld response headers was still active at 65 seconds. The preview
configures a 30-second HTTP timeout, then the interactive runtime reapplies the
five-minute default. A repeat probe was still active at 40 seconds and canceled
with Escape. Starting under an unwritable preview home exited with a raw
`EACCES` diagnostic. The later packaged recovery scenario verified both fixes on
Linux. [Recovery changes in PR #76](https://github.com/ParasRana1729/openfrost/pull/76)

## Earlier core preview checkpoints

### Preview.3 and preview.2 acceptance work

The installed preview.2 passed the latency targets in Windows ConPTY on Node
26.7.

| Measurement | Samples | p95 | Target |
| --- | ---: | ---: | ---: |
| Warm startup to ready status | 30 | 858 ms | ≤2,000 ms |
| Keystroke to visible edit during a 60-second stream over a 1,000-line transcript | 100 | 16 ms | ≤100 ms |
| Escape to visible cancellation acknowledgment | 30 | 48 ms | ≤250 ms |

The fixture verified the exact 100-character draft after streaming and observed
the provider connection close on all 30 canceled requests.

With the installed preview.1, a deterministic harness ran 20 forced exits at each
of four boundaries: request acceptance, during streaming, immediately before the
saved-status append, and immediately after that durable append. All 80 retained
the previously acknowledged turn. Only the 20 post-commit cases retained the new
saved status. An injected `ENOSPC` at the final append showed a save failure and
left the earlier saved turn intact. The torn-tail backup and concurrent-writer
cases passed again in preview.2. The preview runs have tools disabled, so there
is no tool-result boundary.

An independent Hydrogen High trial located the verified decision on both return
visits. Recovering its exact evidence required scrolling the transcript in both
visits. Preview.2 added evidence lookup by turn ID and a valid copyable resume
command. Its installed-package smoke test exercised both fixes. The full
workspace check and all 15 focused editor, extension-dialog, and session-resume
tests passed for preview.2.

The Windows installation test used one temporary npm prefix and one project data
directory. It installed preview.1, upgraded to preview.2, rolled back to
preview.1, and upgraded again. Both versions reopened turns saved by the other,
and all three acknowledged turns were present at the end.

Arch Linux under WSL, using Node 26.9 and a Linux PTY, passed a clean preview.2
package install, fixture-backed streaming and save, and clean exits. Relaunch
restored the answer and made no extra provider call. The controlled timing and
repeated fault tests were run on Windows.

The local `openfrost-preview-0.1.0-preview.2.tgz` had SHA-256
`eb532f7702720e2df6f35f714b8057c7e7cf5344604eebddad843af37f35bbec`.

Preview.3 passed `npm run check` and 189 focused tests covering session
persistence, request consent, credentials, and the terminal. The installed
package passed the Windows ConPTY smoke, including resume by ID beside a damaged
header and the provider switch. On Arch Linux under WSL, a Linux PTY probe
verified that Ctrl+Z keeps the preview active, a stopped process retains its
project lock beyond the stale threshold, and resuming with an expired lease
exits with a diagnostic. The POSIX directory flush and error propagation were
verified with filesystem fault injection.

The founder accepted preview.3 for learning development after confirming AMD
Token Factory and `/resume` worked. Automated return-visit results and remaining
production-readiness checks are tracked in [progress.md](../progress.md).

### Preview.1 live-provider smoke test

The installed preview.1 passed a live AMD Radeon Token Factory smoke test with
`DeepSeek-V4-Flash` through its OpenAI-compatible provider configuration. The
TUI received a streaming response to a synthetic prompt, saved the response, and
restored it after a relaunch. The test used an environment credential reference
and a separate temporary preview home.

### Preview.1 implementation checkpoint

The baseline and preview ran on Windows x64 build 26300, Node 26.7, and Windows
ConPTY. The pinned Pi CLI streamed, canceled, and displayed the saved session on
relaunch. OpenFrost’s packaged command accepted selected evidence, saved a
verified outcome, blocked a concurrent writer, canceled a streamed response
after a resize, and distinguished canceled and interrupted turns on relaunch.
The crash test forcibly stopped the process during streaming and then appended an
incomplete JSONL row. The preview recovered the readable prefix, preserved an
exact backup, and sent no new request on relaunch. The fixture also checked
project isolation, authorization error redaction, and archiving.

The full `npm run check` and all 40 focused session tests passed. The npm audit
of `packages/coding-agent/install-lock` reported zero findings after the
preview’s runtime dependency updates. The broader Pi workspace includes separate
apps and developer tooling.

Two startup observations during concurrent build and test activity ranged from
2.46 to 8.19 seconds. The local `openfrost-preview-0.1.0-preview.1.tgz` had
SHA-256 `d21381bd2bae299613b8aefe1d97089d1e062658d5b6dd8850ea4b97f1ccbb88`.
