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

## OpenFrost 0.2.0 Linux release

The installer includes [PR #84](https://github.com/ParasRana1729/openfrost/pull/84).
The versioned tarball and the latest-release alias have the same SHA-256
`3f746e37036082672c5e9eaf387718a53b029d4dce08d1afa45ced057dee97a6`. The build used the pinned Pi v1.7.0 model catalog on
Linux x86_64 with Node `26.13.1` and npm `12.2.3`. The workspace checks
and offline build passed. The package installed into an empty npm prefix and
reported `OpenFrost 0.2.0`.

The [release notes](https://github.com/ParasRana1729/openfrost/releases/tag/openfrost-v0.2.0)
record the installed-package, live tmux, and rollback results for this
archive.

## Linux project jobs rehearsal

The jobs candidate installed in an empty npm prefix from
`openfrost-preview-0.1.0.tgz`, SHA-256
`4595295fc9fddf88cbd2442e05eeac0d55ff3c58ee7b318b15b3e2deef4b3c62`.
The build included the pending preview presentation and permissions changes.
The host ran Omarchy Linux 7.3.6-11-omarchy x86_64, Node 26.13.1,
npm 12.2.3, node-pty 1.1.0, and tmux 3.8. The packaged scenario used a
120×40 `xterm-256color` PTY, a loopback provider, the date 2026-12-07 UTC,
and a schedule with a known deadline on 2026-12-08. The first report was
held until the question had been submitted. The fixture used a 450 ms
response delay on each request after release.

| Question scheduling | Dispatch order | Submission to answer | Peak active requests |
| --- | --- | ---: | ---: |
| Behind the complete review | Report 1 → report 2 → report 3 → question | 1,881 ms | 1 |
| Priority at the next step boundary | Report 1 → question → report 2 → report 3 | 952 ms | 1 |

The fixture returned the dated scheduler milestone and verified the exact
selected rubric, report, and schedule bytes. Job requests had zero tools
and contained no ambient project text. The provider received report 3
while the terminal was closed. Reopening the original ID showed report 3
running, with reports 1 and 2 saved and zero extra requests. Escape left
the draft private. The existing `feedback.md` survived a collision and
explicit approval created `feedback-approved.md` in selection order.
The tmux rehearsal repeated the priority order, detachment, and approval.

Killing the worker during report 2 preserved report 1 and required explicit
retry of report 2. Pause completed the active step before yielding, and
cancel aborted the active HTTP request. Another project could not see the
job, and a changed endpoint received zero requests before consent. Replaying
a submission after disconnect returned its original ID and dispatched one
request total. Killing the worker just before and after publication exercised
both draft recovery and inode reconciliation. Repeated approval preserved
the saved bytes and inode. Injecting `ENOSPC` at the first result checkpoint
stopped the queue, and reopening displayed the interrupted step.

A separate tmux rehearsal with AMD Radeon Token Factory `DeepSeek-V4-Flash`
reviewed a synthetic cache report and saved `feedback.md` after approval.
It cited the reported p95 change from 12 ms to 48 ms, asked whether the
baseline used the same workload, and suggested repeated runs at three
cache sizes. The live run used the preceding candidate with SHA-256
`93c39099b41bc4a14c75027c6ee8873fe85db7070d4b5751ede88e7fc3c48677`.

The workspace check, isolated test suite, core and learning smoke scenarios,
and permission regression passed. Reproduce the fixture and capture the
provider trace with the answer and draft screens by passing `--json` to the
packaged jobs scenario. [Verification commands](openfrost-core-preview.md#verify-the-package)

The post-review candidate had SHA-256
`cee325e25025edda9061fb3cb8db08ebc4ef6d102dd6bdd2c7d20c50613a7633`.
It passed the same PTY and tmux scenarios. With other verification processes
running, submission to answer took 2,676 ms in the queued trial and 950 ms
in the priority trial. Both orders and peak concurrency matched the first
run. In each trial, editing report 2 after approval left the dispatched
snapshot intact. The `ENOSPC` check also held a client open and verified
that the worker disconnected it and allowed a fresh worker to recover.

## OpenFrost 0.1.0 Linux release

The candidate was built from `a80b84a6b` with the pinned Pi v1.7.0 model
catalog. The SHA-256 of `openfrost-preview-0.1.0.tgz` was
`f2587e30b65f5db3f0808f74ad2852eb3878ba9372cbb62a30ef0325f6e9337d`.
The retained preview.2 tarball had SHA-256
`57cc3907cbc3115a8be7cbd4ec5b593fa6eeeffc98e22b2dfb5c5667fabc787f`.
Both installed into empty npm prefixes and reported their expected versions.
The host ran Omarchy Linux x86_64, kernel `7.3.6-11-omarchy`, Node `26.13.1`,
npm `12.2.3`, tmux `3.8`, and `node-pty@1.1.0` with a 120×40
`xterm-256color` PTY. Automated tests used a loopback HTTP fixture. The
workspace check, 88 focused preview tests, and 13 smoke harness tests passed.

A live AMD Radeon Token Factory `DeepSeek-V4-Flash` turn saved a synthetic
code word in a fresh preview home. A new tmux process reopened the session
with `/resume` and saved a follow-up that returned the same code word.
Both turns had distinct durable IDs. Terminal settings matched before and
after exit. A separate tmux fixture preserved the Unicode draft during
scrollback and a 120×40 to 80×24 resize and restored terminal settings after
both quit and a handled startup failure.

| PTY measurement | Samples | p95 | Target |
| --- | ---: | ---: | ---: |
| Warm launch to a visible edit | 30 | 450.70 ms | ≤2,000 ms |
| Keystroke to visible edit | 100 | 5.48 ms | ≤100 ms |
| Escape to visible cancellation | 30 | 34.29 ms | ≤250 ms |

The fixture ran for 60.14 seconds over 1,100 saved lines, received all
100 edits verbatim, and observed all 30 canceled requests close. The crash
matrix passed 20/20 forced exits at each of acceptance, streaming, immediately
before commit, and immediately after commit. Injected `ENOSPC` and `EROFS`
also passed. Every acknowledged answer survived and reopening sent zero
requests.

Six automated return visits recovered the intended answer and context
unaided. The visits covered a canceled SQLite triage, an interrupted cache
investigation, API key rotation, a canceled rate-limit follow-up, Unicode
search and multiline input during resize, and an interrupted resize
investigation. All six exited cleanly with no wrong-project history or
automatic provider requests on reopen.

All nine installed smoke scenarios passed, including outcome recording and
core and recovery with learning disabled. The recording test created an
outcome through the terminal, checked its evidence and fingerprint after
restart, confirmed zero provider requests during recording, and exercised
duplicate refusal, failed writes, recall consent, drafting, reuse, and
forgetting. Preview.2 reopened the same conversation and saved a follow-up
without the v2 outcome in its provider request. Re-upgrade restored local
evidence inspection. The same-prefix installer rehearsal made three explicit
requests, saved three turns, and preserved the verified outcome and skill draft.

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
as the preview home. The [Windows release rehearsal](#windows-release-rehearsal)
records the subsequent ConPTY checks.

Windows run 47328593933 rebuilt preview.2 with a different checksum than the
earlier rehearsal archive, which skipped the Windows checks job. The Windows
release rehearsal now records the rebuilt archive's checksum and verifies
it after transfer.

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

## Windows release rehearsal

The [Windows CI checks for `682826b42`](https://github.com/ParasRana1729/openfrost/actions/runs/47341616778/job/145070643085)
passed all eight installed loopback scenarios, including paired trials and core
and recovery with learning disabled. This push run did not execute the opt-in
latency, rollback, or integrity jobs.

For the local rehearsal, the candidate was `0.1.0-preview.3` at
`682826b42d3f19f4a31ffb4b35f093b3b4e8a39d`. The Windows build used the
published Pi v1.7.0 model data and `build:offline`. The tarball installed into
an empty npm prefix and reported the expected preview version and Pi revision.
Its SHA-256 was `cf008b285eb2fecbe4ffe9e468615a946a8fd7c5bab2189ade0cbfc6aff60e67`.
The host ran Windows 11 Home Single Language x64 (build 26300.10075), Intel
Core i5-12450H, Node `24.23.0` x64, npm `12.0.2`, and `node-pty@1.1.0`
with a 120×40 ConPTY.

The rollback installer was rebuilt from `4734e0244d46f8c0826b241acdc1f7a89ae36ca5`
on the same host. Its SHA-256, `eb532f7702720e2df6f35f714b8057c7e7cf5344604eebddad843af37f35bbec`,
matches the earlier Windows preview.2 archive.

**Crash recovery on the unmodified candidate: failed.** The matrix injected
all 80 crashes and both storage errors. After lease expiry the fourth
acceptance case refused to reopen with “This project is open in another
preview.” The retained owner marker named PID 27680; that PID belonged to
`svchost`, and Node's liveness probe returned `EPERM`. The stale lock prevented
recovery even though the writer had exited. The matrix stopped at that case.

**Version switching on the unmodified candidate: passed.** A single prefix
went from preview.2 to preview.3, back to preview.2, then to preview.3 again.
Three explicit turns produced three requests; the original transcript prefix,
verified outcome and skill draft survived. A second same-prefix run approved and
applied a skill on preview.3. The downgraded provider request included the
previous answer and a placeholder, but neither the skill ID nor its procedure.
After re-upgrade the request included the skill again. Four explicit turns made
four requests. Both transcript prefixes and the approved skill store were
preserved.

After `/quit` (exit 0) and an invalid model launch (exit 1), the parent
PowerShell console had its original input/output modes (`503/7`) and visible
cursor. A line typed at the shell was read back intact.

**Local rebuild with the Windows owner fix.** The base was `682826b42`;
the changed `packages/coding-agent/src/openfrost/storage.ts` had Git blob ID
`2f0479deec922d6a734da553889709f0e5166809`. The rebuilt preview.3 tarball
had SHA-256 `334749b610f4f4983b6f83216a1fdffdf417531a011995726bb71c5236cd8fa1`.
This checksum identifies the local build, not a published release. The 14
focused storage tests passed, including refusal to steal a live stale lock and
recovery when the old PID resolves to a different process.

The rebuilt installer passed all eight smoke scenarios and both downgrade
scenarios. The same-prefix, applied-skill and terminal cleanup probes above
passed again. The integrity matrix passed 20/20 at each of the four crash
boundaries plus both storage errors. All acknowledged turns survived unchanged;
reopen sent zero requests and all 62 explicit retries used new turn IDs.
The POSIX `chmod` denial case does not run on this Windows host.
[Local command output](verification/windows-conpty-79.txt)

| ConPTY latency on the rebuilt installer | Samples | p95 | PRD target |
| --- | ---: | ---: | ---: |
| Warm launch to first visible edit | 30 | 1,119.24 ms | ≤2,000 ms |
| Keystroke to visible edit | 100 | 32.34 ms | ≤100 ms |
| Escape to visible cancellation | 30 | 76.80 ms | ≤250 ms |

All three targets passed. The loopback stream ran for 60.05 seconds after
1,100 saved lines. The provider received the exact 100-character draft and
observed all 30 canceled requests disconnect. Timings end at the ConPTY frame,
not the desktop compositor.

**Live provider: passed.** On the same Windows x64 host, the rebuilt tarball
(SHA-256 `334749b6…8fa1`, application source committed in `dfd91b344`) was
installed into a new npm prefix. The installed `openfrost-preview.cmd` ran
under ConPTY in an empty project with a fresh preview home. Its `models.json`
selected `local/qwen2.5-0.5b-instruct` over the OpenAI-compatible API.
[llama.cpp b8159](https://github.com/ggml-org/llama.cpp/releases/tag/b8159)
ran [Qwen2.5-0.5B-Instruct Q4_K_M](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67)
on the host CPU. Both answers came from model inference; no hosted credential
was used.

The first turn asked for a randomly generated identifier and saved the answer
`FROST-9E4F95`. After `/quit`, a new process selected that conversation with
`/resume`. Reopening displayed the saved turn and made zero inference requests.
The follow-up asked “What was the identifier from our previous turn? Reply with
just the identifier.” The outgoing history included the previous assistant
answer. The model returned `FROST-9E4F95` again. The transcript contained two
distinct saved turns in the same session; both processes exited normally.
[Turn IDs, request counts and model checksum](verification/windows-conpty-79.txt)

**Release acceptance: open.** The [PR #80 CI run](https://github.com/ParasRana1729/openfrost/actions/runs/47355128157)
packed the same `334749b6…8fa1` tarball and passed all eight installed smoke
scenarios. It skipped the opt-in Windows release rehearsal. Run that rehearsal
on the intended release artifact and verify exact multiline Unicode input,
cursor, focus and scroll through resize, and legibility without color.

In a separate installed-command regression on this host, a writer saved one
answer and stalled after accepting its follow-up. The patched opener refused
the live writer after lease expiry, then recovered the abandoned lock after
forced exit. Both the patched writer and the original `cf008b28…0e67`
`PID:UUID` writer preserved the transcript and generated no replay. A legacy
PID that is already reused and inaccessible still requires the
[offline recovery procedure](openfrost-core-preview.md#recover-a-legacy-windows-project-lock).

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
