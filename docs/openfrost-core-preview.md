# OpenFrost Core Preview

This checkout is the OpenFrost successor. It starts at Pi v1.7.0, commit
`fb0fe823539f6d04850f6e34748c01f01f212e1f`. The preview uses Pi’s renderer,
editor, agent loop, provider integration, and JSONL history. The preview
command is `openfrost-preview`. The development artifact has its
own package name and installs one application command.

## Build and pack on Windows

Run the following in PowerShell from the repository root. Use Node 22.19 or
later as required by Pi. The recorded smoke run uses Node 26.7.

```powershell
npm ci --ignore-scripts
New-Item -ItemType Directory -Force .artifacts, packages/ai/src/providers/data | Out-Null
npm pack @earendil-works/pi-ai@1.7.0 --ignore-scripts --pack-destination .artifacts
tar -xzf .artifacts/earendil-works-pi-ai-1.7.0.tgz -C packages/ai/src/providers/data --strip-components 4 package/dist/providers/data
npm run check:model-data
npm run build:offline
$frostStage = node scripts/stage-openfrost-preview.mjs
npm pack $frostStage --pack-destination .artifacts --ignore-scripts
npm install -g --ignore-scripts ./.artifacts/openfrost-preview-0.1.0-preview.3.tgz
openfrost-preview --version
```

Using the v1.7.0 catalog snapshot keeps the baseline tied to its published model
IDs. Live catalog hydration changes those IDs over time. Some upstream tests
reference exact historical IDs.

## Try the workflow

1. Set a provider API key in the current shell. Run `openfrost-preview` from the
   project directory and choose a configured model with `/model`. You can also
   pass `--model provider/model`. Preview-specific provider configuration lives
   in `models.json` under the preview home.
2. Run `/attach build.log` to select a UTF-8 text file up to 16 KiB. Submit a
   question and confirm sending the snapshot to the chosen model. Use `/sources`
   to view the selected or most recently sent excerpt and its SHA-256.
   Use `/sources <turn-id>` to open evidence for a specific verified outcome.
   A session with attached evidence asks for consent before sharing its history
   with a new provider or endpoint. Declining keeps the draft in the composer.
3. After a successful answer, run `/outcome` followed by the verified result and
   how you checked it. Confirm the result and use `/outcomes` to inspect it.
4. Press Escape to cancel an active turn. Exit with `/quit`. Use
   `openfrost-preview --continue` for the latest session or `/resume` for the
   project’s session picker. The exit message gives an exact `--session`
   command to run from the same project. `/archive` removes the session from
   the picker and preserves its JSONL in a sibling archive directory.

Each launch uses the real path of its working directory to identify the project.
The default data home is `~/.openfrost-preview`. Use
`OPENFROST_PREVIEW_HOME` to select another local directory. Selected excerpts
are part of saved session history. Protect the home, archive, and any recovery
backup as you would the original source files. The preview reads provider
credentials but disables shell commands in their configuration. Pi’s model
runtime, model catalog shipped with the package, and terminal UI are reused. The
OpenFrost entry point supplies a tool-free runtime with bundled commands and
explicit file selection. Quit to release the project lock before opening
another preview for the same project. Recovery preserves damaged headers
in the project’s quarantine directory and keeps a backup of repaired tails.

## Verify the package

Install the tarball into a clean temporary npm prefix and obtain
`node-pty@1.1.0` in a separate temporary prefix. Run the test against the
installed bundle. Both arguments are file system paths.

```powershell
node scripts/openfrost-preview-smoke.mjs <installed-openfrost-bundle-js> <node-pty-module-dir>
```

The smoke test uses a loopback fixture with no production credentials. It checks
selected input, streamed output, saved outcome references, concurrent access,
cancellation, process termination, torn-tail recovery, and another project’s
clean history. The fixture also resumes a healthy session beside a damaged
header and switches providers to verify that declining consent sends zero
requests to the second endpoint.

## Implementation checkpoint

The baseline and preview ran on Windows x64 build 26300, Node 26.7, and
Windows ConPTY. The pinned Pi CLI streamed, canceled, and displayed the saved
session on relaunch. OpenFrost’s packaged command accepted selected evidence,
saved a verified outcome, blocked a concurrent writer, canceled a streamed
response after a resize, and distinguished canceled and interrupted turns on
relaunch. The crash test forcibly stopped the process during streaming and then
appended an incomplete JSONL row. The preview recovered the readable prefix,
preserved an exact backup, and sent no new request on relaunch. The fixture also
checked project isolation, authorization error redaction, and archiving.

The full `npm run check` and all 40 focused session tests passed. The npm audit of
`packages/coding-agent/install-lock` reported zero findings after the preview’s
runtime dependency updates. The broader Pi workspace includes separate apps
and developer tooling.

Two startup observations during concurrent build and test activity ranged from
2.46 to 8.19 seconds. The warm-start distribution and latency thresholds still
require the PRD’s controlled measurement. The forced-exit fixture covers
interruption during streaming and a synthetic torn tail.

The local `openfrost-preview-0.1.0-preview.1.tgz` has SHA-256
`d21381bd2bae299613b8aefe1d97089d1e062658d5b6dd8850ea4b97f1ccbb88`.

## Live-provider smoke test

The installed preview.1 passed a live AMD Radeon Token Factory smoke test with
`DeepSeek-V4-Flash` through its OpenAI-compatible provider configuration.
The TUI received a streaming response to a synthetic prompt, saved the
response, and restored it after a relaunch. The test used an environment
credential reference and a separate temporary preview home.

## Acceptance work

The installed preview.2 passed the latency targets in Windows ConPTY.

| Measurement | Samples | p95 | Target |
| --- | ---: | ---: | ---: |
| Warm startup to ready status | 30 | 858 ms | ≤2,000 ms |
| Keystroke to visible edit during a 60-second stream over a 1,000-line transcript | 100 | 16 ms | ≤100 ms |
| Escape to visible cancellation acknowledgment | 30 | 48 ms | ≤250 ms |

The fixture verified the exact 100-character draft after streaming and observed
the provider connection close on all 30 canceled requests.

With the installed preview.1, a deterministic harness ran 20 forced exits at
each of four boundaries: request acceptance, during streaming, immediately
before the saved-status append, and immediately after that durable append.
All 80 retained the previously acknowledged turn. Only the 20 post-commit
cases retained the new saved status. An injected `ENOSPC` at the final
append showed a save failure and left the earlier saved turn intact.
The torn-tail backup and concurrent-writer cases passed again in preview.2.
The preview runs have tools disabled, so there is no tool-result boundary.

An independent Hydrogen High trial located the verified decision on both return
visits. Recovering its exact evidence required scrolling the transcript in both
visits. Preview.2 adds evidence lookup by turn ID and a valid copyable resume
command. Its installed-package smoke test exercised both fixes.
The full workspace check and all 15 focused editor, extension-dialog, and
session-resume tests passed for preview.2.

The Windows installation test used one temporary npm prefix and one project
data directory. It installed preview.1, upgraded to preview.2, rolled back to
preview.1, and upgraded again. Both versions reopened turns saved by the other,
and all three acknowledged turns were present at the end.

Arch Linux under WSL, using Node 26.9 and a Linux PTY, passed a clean
preview.2 package install, fixture-backed streaming and save, and clean exits.
Relaunch restored the answer and made no extra provider call. The controlled
timing and repeated fault tests were run on Windows.

The local `openfrost-preview-0.1.0-preview.2.tgz` has SHA-256
`eb532f7702720e2df6f35f714b8057c7e7cf5344604eebddad843af37f35bbec`.

Preview.3 passed `npm run check` and 189 focused tests covering session
persistence, request consent, credentials, and the terminal. The installed
package passed the Windows ConPTY smoke, including resume by ID beside a
damaged header and the provider switch. On Arch Linux under WSL, a Linux PTY
probe verified that Ctrl+Z keeps the preview active, a stopped process retains
its project lock beyond the stale threshold, and resuming with an expired
lease exits with a diagnostic. The POSIX directory flush and error propagation
were verified with filesystem fault injection.

The owner and invited-user pilot on real project work remains open. The
learning preview follows acceptance of the core.
