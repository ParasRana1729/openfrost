# 05 Verify the release on each supported combination

Status: in progress. The owner selected Linux PTY/tmux and Windows ConPTY for release verification. Public rollout depends on the outstanding compatibility checks and ticket 04.

- [ ] Verify clean install, live turn, resume, upgrade, downgrade, terminal recovery, response targets and applicable integrity and context checks on the intended release artifacts for Linux PTY/tmux and Windows ConPTY. Windows release acceptance remains open.
- [ ] Publish supported combinations and switching instructions, retain a known-good installer and rehearse rollback before switching the public default.
- [ ] Record actual artifact and environment results. Keep public rollout pending until the release gates pass.

Source: [Milestone 4](../../../PRD.md#further-notes) and [open production gates](../../../progress.md#production-gates).

## Linux candidate verification

Tested `47db8524b` on Omarchy Linux x86_64, kernel `7.3.6-11-omarchy`, Node `26.13.1`, tmux `3.8` and `node-pty@1.1.0`. The clean-prefix tarball had SHA-256 `931e0bd38e7215b5020f7c7497d401279926b24d5fad8ea16f0fba8bbb359177`.

- The installed package passed core, recall, skills, reuse and recovery with the loopback fixture and an earlier installed preview. Six of six return visits found the intended session and context with zero automatic requests on reopen.
- In a fresh preview home with the owner's configured AMD model, DeepSeek-V4-Flash saved a synthetic identifier. A fresh process reopened the session and returned the identifier in response to a follow-up.
- During tmux resize from 120×40 to 80×24 and scrollback, the composer preserved the exact Unicode draft. Shell terminal settings matched the pre-launch settings after both normal exit and an unknown-model failure.
- Linux PTY p95 from 30 warm launches to the first visible edit was 514.02 ms. For 100 edits during a 60-second stream over 1,100 transcript lines, p95 was 1.40 ms. For 30 cancellations, visible acknowledgment p95 was 28.06 ms and the provider saw all 30 disconnects.
- A same-prefix install of the earlier preview, upgrade, downgrade and re-upgrade preserved the session and verified outcome. Five explicit turns produced five provider requests, and the provider switch prompted before dispatch. The earlier tarball had SHA-256 `1b8f0dad8a3a21f50f7c99faa01e9ffdf25958326a5e6a33ff7559cafb43eab9`.

### Session integrity (C4)

On the same installed artifact, the loopback fixture passed the following cases through Linux PTY at 120×40.

| Forced exit or injected storage error | Passed |
| --- | ---: |
| At acceptance, after writing the turn start and before provider dispatch | 20/20 |
| During visible streaming | 20/20 |
| Immediately before the flushed commit append | 20/20 |
| Immediately after the flushed commit append | 20/20 |
| `ENOSPC` on the commit append | 1/1 |
| `EROFS` on the commit append | 1/1 |

Every prior acknowledged answer and all 20 post-commit answers survived. Reopening sent zero automatic requests. There were zero duplicate submissions, and each of the 62 explicit retries saved with a distinct turn ID. Both injected storage errors showed `Save failed` with guidance to check storage and reopen. The installed core smoke also rejected a concurrent writer and recovered a torn final record while preserving the original bytes in a backup. The tool-result boundary remains applicable when tools are enabled.

## Windows candidate verification

At `facb50bd7` the clean-prefix installed candidate passed all five loopback scenarios under ConPTY: core, recall, skills, reuse and recovery. The runner used Windows NT 10.0.26100.0 AMD64, Node `26.14.0` x64 and `node-pty@1.1.0`. The tarball had SHA-256 `c6dbcd516e6fcc5652ba33fa246e4207a1baf966f40733afb56cf42e09976c9a`. [Windows CI log](https://github.com/ParasRana1729/openfrost/actions/runs/47323868776/job/145009917887)

The opt-in Windows CI job measures ConPTY latency on the installed candidate and
rehearses a same-prefix install of preview.2, upgrade, downgrade and re-upgrade.
The rollback input is rebuilt from pinned source and verified against the
producing job's SHA-256 after transfer. The job logs the artifact
hashes, runner details, raw timing samples, p95 values and round-trip outcome.
The same job runs the repeated crash and injected storage-fault matrix.
See the [Windows switching and rollback instructions](../../../docs/openfrost-core-preview.md#switch-versions-or-roll-back-on-windows).

The original installer failed to reopen an interrupted session after Windows
reassigned its writer PID. The patched local and [PR CI](https://github.com/ParasRana1729/openfrost/actions/runs/47355128157)
tarballs both had SHA-256 `334749b610f4f4983b6f83216a1fdffdf417531a011995726bb71c5236cd8fa1`.
The patched local build passed live Qwen save/resume, latency, all 80 crashes,
both storage failures, same-prefix rollback and terminal cleanup.
CI passed all eight installed smoke scenarios; the opt-in release rehearsal
was skipped. [Windows test record](../../../docs/openfrost-preview-verification.md#windows-release-rehearsal)

Before accepting Windows, run the opt-in rehearsal on the intended release
artifact and record its provenance and checksum. On that artifact verify exact
multiline Unicode input, cursor, composer focus and scroll preservation during
a 120×40 to 80×24 resize, and legibility without color.
