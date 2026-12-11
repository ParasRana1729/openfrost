# OpenFrost Core Preview

OpenFrost is a personal terminal agent with durable JSONL session history and
project-scoped learning. The preview command is `openfrost-preview`. The
staged package has its own package name and installs one application command.

## Build and pack on Windows

Run the following in PowerShell from the repository root using Node 22.19 or
later.

```powershell
npm ci --ignore-scripts
New-Item -ItemType Directory -Force .artifacts, packages/ai/src/providers/data | Out-Null
npm pack @earendil-works/pi-ai@1.7.0 --ignore-scripts --pack-destination .artifacts
tar -xzf .artifacts/earendil-works-pi-ai-1.7.0.tgz -C packages/ai/src/providers/data --strip-components 4 package/dist/providers/data
npm run check:model-data
npm run build:offline
$frostStage = node scripts/stage-openfrost-preview.mjs
npm pack $frostStage --pack-destination .artifacts --ignore-scripts
npm install -g --ignore-scripts ./.artifacts/openfrost-preview-0.2.0.tgz
openfrost-preview --version
```

Using the pinned `@earendil-works/pi-ai@1.7.0` catalog snapshot keeps model IDs
reproducible. Live catalog hydration changes those IDs over time, and existing
tests reference exact snapshot IDs.

## Try the workflow

1. Set a provider API key in the current shell. Run `openfrost-preview` from the
   project directory and choose a configured model with `/model`. You can also
   pass `--model provider/model`. Preview-specific provider configuration lives
   in `models.json` under the preview home.
2. Ask a question or send a follow-up from the composer. Press Escape to cancel
   an active turn. To have Frost change a file, run `/permissions`, select
   **Workspace write**, and send the request.
3. Exit with `/quit`. Use `openfrost-preview --continue` for the latest session
   or `/resume` for the project’s session picker. The exit message gives an
   exact `--session` command to run from the same project. `/archive` removes
   the session from the picker and preserves its JSONL in a sibling archive
   directory.

For [AMD Radeon Token Factory](https://developer.amd.com.cn/radeon/tokenfactory),
set `RADEON_API_KEY` in your shell before starting OpenFrost. Open `/model`
and search for `amd-token-factory` to select a streaming chat model. You can also launch with
`--model amd-token-factory/<model-id>`. OpenFrost caches the AMD catalog for
five minutes and can reopen saved sessions using the cached list.

Choose **Liquid Glass (experimental)** in `/theme` for a dark glass presentation.
Its workspace header catches the light once when it appears. Set
`OPENFROST_REDUCED_MOTION=1` before launch to keep the highlight still.

Each launch uses the real path of its working directory to identify the project.
The default data home is `~/.openfrost-preview`. Use `OPENFROST_PREVIEW_HOME` to
select another local directory. Earlier sessions retain their saved excerpts.
These sessions ask for consent before sharing history with a new provider or
endpoint. Declining keeps the draft in the composer. The preview reads provider
credentials and disables shell commands in their configuration. OpenFrost uses
its bundled model runtime, packaged catalog, and terminal UI. Quit to release the
project lock before opening another preview for the same project. Recovery preserves
damaged headers in the project’s quarantine directory and keeps a backup of repaired
tails.

### File permissions

`/permissions` opens the file permission picker. Each session starts in
**Chat only**. **Read only** enables reading project text
files. **Workspace write** also enables creating, overwriting, and editing
project files. File tools reject paths outside the project, links, and the
preview data directory. File tool results go to the active model and are saved
in the session. Changing providers or endpoints asks before sharing that history.
Shell commands are disabled in the preview.

### Review reports with `/jobs` on Linux

Use a project with a Markdown rubric, three Markdown reports, and a course
schedule containing a dated deadline. Start `openfrost-preview` in that
project and choose a configured model.

1. Open `/jobs` and choose **Review reports**. Enter the rubric path, then
   each report path in selection order. Submit a blank path to finish the
   list, then enter the review instruction. Use Page Up and Page Down to
   review a long disclosure and choose **Submit job** after checking the
   files, model, and endpoint. Copy the saved job ID.
2. While report 1 is running, return to **Project jobs** and choose **Ask
   with priority**. Enter the schedule path and ask “What's due tomorrow?”
   Confirm the inputs. After report 1, the question gets the project's next
   job request. Use **Refresh**, then **Read answer** to open the saved answer.
3. Close the terminal during report 2. Start the command again in the same
   project with the same preview home and open `/jobs`. Select the original
   ID and refresh to see the checkpoints. If the worker itself stopped during
   a request, choose **Retry step** to retry explicitly. **Pause** waits for
   the current step to finish, and **Cancel job** stops an active request.
4. Choose **Inspect draft** when feedback is ready. Scroll with the arrow or
   page keys and check the destination. Press Enter to open the save choices,
   then choose **Approve and save**. Escape leaves the draft private. If
   `feedback.md` already exists, choose **Change filename**, inspect the draft
   at its new destination, and approve again.

A review accepts up to eight reports and one rubric, each up to 32 KiB of
UTF-8 text. A question accepts one schedule within the same limit. Approving
a job lets the worker use the selected snapshots. Each review request gets
one report and the rubric. A changed endpoint requires fresh approval, and
job requests have no tools. Job files live under `jobs/` in the preview home.
Choose **Ask in queue** to let earlier ready reviews finish first. Reviews
added later wait behind the question.

### Recover a legacy Windows project lock

If startup says “This project is open in another preview”, first `/quit` the
other preview or, after a crash, wait at least 11 seconds and retry. An older
`PID:UUID` owner marker cannot distinguish the original writer from a process
that Windows later assigned the same PID. `Access denied` (`EPERM`) does not
prove the writer exited. Neither does an old heartbeat: the writer may be
suspended. Do not kill the process listed in the marker or remove a live lock.

For a project that still will not open, use this offline recovery on the
machine that owns the **local** preview home:

1. Close previews using this home. From PowerShell in the original project,
   identify its lock and record the **entire** owner token and preview home.
   These commands use the preview's project hash and resolve the project data
   directory before locating its sibling lock.

   ```powershell
   $previewHome = if ($env:OPENFROST_PREVIEW_HOME) { (Resolve-Path -LiteralPath $env:OPENFROST_PREVIEW_HOME).Path } else { Join-Path $HOME '.openfrost-preview' }
   $id = node -p "require('node:crypto').createHash('sha256').update(require('node:fs').realpathSync(process.cwd())).digest('hex')"
   if ($LASTEXITCODE -ne 0 -or $id -notmatch '^[a-f0-9]{64}$') { throw 'Cannot identify project' }
   $projectData = Join-Path (Join-Path $previewHome 'projects') $id
   $projectData = node -p "require('node:fs').realpathSync(process.argv[1])" -- "$projectData"
   if ($LASTEXITCODE -ne 0 -or -not $projectData) { throw 'Cannot resolve project data directory' }
   $lock = "$projectData.lock"
   $owner = Join-Path $lock 'owner'
   Get-Content -LiteralPath $owner -Raw -ErrorAction Stop
   ```

2. **Verify the previous writer is gone.** Perform a full Windows **Restart**,
   not sleep or hibernation. A writer that
   held the recorded token before the restart cannot still be running. Keep
   all previews closed and prevent other launches during recovery. From the
   same project and preview home, repeat step 1. If the lock disappeared, try
   normal resume. If the token changed, or another host could be writing to
   this home, stop; this procedure no longer establishes exclusive access.
3. Back up the entire project data directory, then rename **only the sibling
   lock directory**. Leave the JSONL, skill store and archives in place. The
   checks below require the exact pre-restart legacy token.

   ```powershell
   $recorded = Read-Host 'Paste the full PID:UUID recorded before restart'
   if ($recorded -notmatch '^[1-9]\d*:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'Not a legacy owner token' }
   $boot = (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime()
   if ((Get-Item -LiteralPath $owner -ErrorAction Stop).LastWriteTimeUtc -ge $boot) { throw 'Owner marker does not predate this boot' }
   $suffix = [guid]::NewGuid().ToString('N')
   Copy-Item -LiteralPath $projectData -Destination "$projectData.backup-$suffix" -Recurse -Force -ErrorAction Stop
   $entries = @(Get-ChildItem -LiteralPath $lock -Force -ErrorAction Stop)
   if ($entries.Count -ne 1 -or $entries[0].Name -ne 'owner' -or
       (Get-Content -LiteralPath $owner -Raw -ErrorAction Stop) -cne $recorded) { throw 'Lock changed; stop' }
   Rename-Item -LiteralPath $lock -NewName "$id.lock-recovered-$suffix" -ErrorAction Stop
   ```

4. Run the patched `openfrost-preview` in the original project, open `/resume`,
   and check the last saved answer and any interrupted turn before submitting
   another prompt. Keep the backup and renamed lock until you have confirmed
   the transcript. Reopening does not retry an interrupted turn.

### Record a result you verified

Outcome reports go through the normal credential and consent checks before
dispatch. The composer no longer opens a verification dialog when you submit
one. After a saved turn settles (for example after
project tool checks, a multi-turn resolution report, or periodic turn and tool
intervals), OpenFrost can run a bounded, credential-redacted background review
with the active model when the turn's endpoint and any protected history
match current consent. The review uses the model-visible transcript and can
include active skills already shared with that endpoint in this session.
Earlier turns provide context for the latest turn. If that turn establishes
or verifies a concrete resolution, OpenFrost stages a proposal locally and shows
`1 outcome draft (/verify-outcome)` in the status bar. Sending a new message,
switching or closing the session, or running `/verify-outcome` or
`/review-outcome` cancels any in-flight background review.

Run `/review-outcome` on demand to ask the active model to review the latest
saved turn and open the staged proposal immediately. OpenFrost asks before
sharing with a changed endpoint, sending unapproved protected history, or
including project skill summaries.
Run `/verify-outcome` (or open `/skills`, which lists eligible pending outcome
proposals at the top) to inspect the staged outcome, redacted evidence, and any
model-authored skill draft or update. Choose **Save verified outcome locally**,
**Edit before saving**, **Dismiss proposal**, **Enter manually**, or **Cancel**.
OpenFrost discards unapproved proposals when a newer turn takes their place
or you archive the session.

When the latest turn has a saved answer and is eligible for verification,
`/verify-outcome` opens the manual editors if there is no pending proposal.
Manual entry sends zero provider requests. The command is disabled with
`--no-learning`. Redact credentials and sensitive material before entering
text, then review the turn reference and confirm the local save. Escape closes
the dialog without recording a result.

OpenFrost saves approved outcomes and evidence in the project transcript,
creates or updates inactive skill drafts in `skills.json` (which still require
explicit approval in `/skills`), and keeps `--no-learning` free of automatic
review, recall, drafting, and reuse. A later matching prompt can offer the saved
summary and provenance for consent. Open the evidence locally with
`/recall-source` or review drafted procedures with `/skills`.

### Recall an earlier result

Ask your question in a fresh session. If the project's active history contains
a matching verified outcome, OpenFrost offers it along with its original
session, turn, and source fingerprint. The dialog names the destination and
offers to send the prompt with or without the recalled outcome. Escape keeps
the draft.

Recall uses recorded outcomes from this preview and earlier versions. It
searches up to 256 recent active sessions within a read budget of 16 MiB.

Use the displayed `/recall-source <session-id> <turn-id>` command to inspect the
saved excerpt locally. The viewer displays control characters as escapes where
they could affect terminal rendering. The approved model request includes the
outcome and its provenance. Sessions containing recalled context ask before
sharing that history with a different provider or endpoint.

### Review and reuse a project skill

When OpenFrost finds an existing verified outcome, it can turn that outcome into
a draft procedure with a trigger, prerequisites, steps, a verification check,
and the source. Use `/skills` to inspect the draft and its saved evidence, then
approve or decline it. The workflow starts from a verified outcome recorded
in the project.

When a matching request would add a skill to the session, **Use approved
project skill?** shows the version, procedure, source, and model destination.
Choose **Send with skill vN** to include the procedure, **Send without skill**
to leave it out of the turn, or Escape to keep the draft. Changed prerequisites
require an additional confirmation. Reuse follows the preview's ordinary tool
permissions.

Use `/skills` to edit a procedure, disable a version, or revert to a reviewed
version. Edits await review while the current approved version stays active.
Disabling a version can still leave the original outcome available through the
separate recall prompt. **Forget skill** clears the procedure and its drafts.
**Forget outcome** also excludes the underlying result from recall and future
drafts. Both actions show where the local transcript is retained.

Launch with `openfrost-preview --no-learning` to suspend automatic recall,
drafting, and skill reuse for that invocation. The status line displays
**Learning disabled**. Resumed provider requests omit recalled outcomes and
applied skills from earlier turns. The local transcript and consent for
earlier file attachments remain available.

## Switch versions or roll back on Windows

Keep the installer and build checksum for each build you use. The manual
**CI** workflow rebuilds a preview.2 rehearsal installer from commit
`4734e0244d46f8c0826b241acdc1f7a89ae36ca5`. It logs the archive's SHA-256
and checks it again after downloading the artifact on Windows. Use the
checksum from the build that supplied your installer.

Quit all OpenFrost sessions before replacing the installation. From PowerShell,
set `$installer` to the earlier tarball and make a timestamped copy of the
preview home before changing versions. Use the same npm prefix you installed
into and keep the same working directory and preview home when reopening a
session.

```powershell
$installer = (Resolve-Path 'openfrost-preview-0.1.0-preview.2.tgz').Path
$expected = '<SHA-256 from your installer build record>'
if ((Get-FileHash $installer -Algorithm SHA256).Hash -ne $expected) {
    throw 'Unexpected preview.2 installer checksum.'
}
$previewHome = if ($env:OPENFROST_PREVIEW_HOME) {
    $env:OPENFROST_PREVIEW_HOME
} else {
    Join-Path $HOME '.openfrost-preview'
}
$backup = "${previewHome}.backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item -LiteralPath $previewHome -Destination $backup -Recurse -ErrorAction Stop
npm install -g --ignore-scripts $installer
if ($LASTEXITCODE -ne 0) { throw 'OpenFrost install failed.' }
openfrost-preview --version
```

From the original project directory, use `/resume` to find the session and
check that the last saved answer is present. If the earlier build cannot open
the session safely, quit and reinstall the newer tarball using the same npm
prefix. Keep the current preview home and its backup so turns saved after
switching versions remain available. To upgrade again, verify the newer
tarball's checksum against its build record and install it with the same npm
command.

## Verify the package

The [CI workflow](../.github/workflows/ci.yml) lists the workspace checks and
focused tests for the preview. Pushes to main and pull requests run the Windows
installed smoke independently of the preview.2 build. Run **CI** manually in
GitHub Actions to run the extended Windows latency, installer rollback,
learning-history downgrade, and repeated crash checks.

The Windows checks also run `scripts/openfrost-preview-stale-lock.mjs` with
the installed bundle and node-pty paths. It stalls a real writer past lease
expiry and checks rejection before exit and recovery afterward for both owner
formats. Pass an installed `PID:UUID` build as a third argument to exercise
its original writer; the candidate-only run uses the older on-disk marker
for the legacy case.

To verify the packaged artifact end to end, install the tarball into a clean
temporary npm prefix and obtain `node-pty@1.1.0` in a separate temporary prefix.
From the repository root, run the smoke script against the installed bundle.
Replace the two arguments below with their paths.

```powershell
node scripts/openfrost-preview-smoke.mjs <installed-openfrost-bundle-js> <node-pty-module-dir>
```

Pass the previous installed bundle as a third argument to also verify that it
can reopen the new session and continue without sharing recalled details.

The smoke test runs all scenarios in isolated preview homes with loopback
providers. Use `--scenario` with one name or a comma-separated list. The
`core` and `core-no-learning` scenarios check
plain prompts, streamed output, the `/resume` picker, concurrent access,
cancellation, process termination, torn-tail recovery, and project isolation. It
also reopens a healthy session beside a damaged header and verifies consent when
a session containing an earlier attachment changes providers.

Run the permission regression with the same installed bundle and node-pty paths.
It checks file changes, denied paths, provider-switch consent, and recovery after
an interruption between a saved tool result and the model response.

```powershell
node scripts/openfrost-preview-permissions.mjs <installed-openfrost-bundle-js> <node-pty-module-dir>
```

On Linux, run the packaged `/jobs` scenario and its worker recovery checks.
The scenario compares priority and queued answers, closes and reopens the
terminal, and exercises worker interruption, cancellation, and approval. It
also checks scrolling and approval controls on an 80×24 terminal.
The integrity check kills the worker around report checkpoints and publication
and injects a storage failure. `--json` saves request order and timings.

```bash
node scripts/openfrost-preview-jobs.mjs <installed-openfrost-bundle-js> <node-pty-module-dir> --json /tmp/openfrost-jobs-results.json
node scripts/openfrost-preview-jobs-integrity.mjs <installed-openfrost-bundle-js>
```

`recall` seeds two projects with a shared symptom and conflicting fixes. The
smoke verifies that each fresh session offers the correct outcome, opens the
saved evidence, and excludes failed or interrupted attempts. It also verifies
sending without recall and re-consent on a provider switch.

`skills` and `reuse` exercise the full draft, review, reuse, and owner-control
workflow. `trials` compares the same prompts in fresh sessions with learning
enabled and disabled across two projects. It includes an intentionally
disabled skill and records saved answers, time to the expected result,
repeated explanations, and tool steps. The fixture returns a scripted answer
when the request contains the expected procedure.

`recovery` and `recovery-no-learning` withhold provider response headers and
check that OpenFrost times out after about 30 seconds, keeps the draft, and
saves a new turn when you retry. They also verify startup guidance for an unusable
preview home. A permission check runs when the host enforces read-only
directory permissions for the test process.

## Status and verification records

Historical build checksums, latency measurements, fault-injection matrices, and
automated return-visit results are in the
[preview verification record](openfrost-preview-verification.md). Requirement
status, founder acceptance, and open production-readiness gates are tracked in
[progress.md](../progress.md) against [PRD.md](../PRD.md).
