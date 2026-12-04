# OpenFrost Core Preview

This checkout is the OpenFrost successor. It starts at Pi v1.7.0, commit
`fb0fe823539f6d04850f6e34748c01f01f212e1f`. The preview uses Pi’s renderer,
editor, agent loop, provider integration, and JSONL history. The preview
command is `openfrost-preview`. The development artifact has its own package
name and installs one application command.

## Build and pack on Windows

Run the following in PowerShell from the repository root using Node 22.19 or
later as required by Pi.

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
2. Ask a question or send a follow-up from the composer. Press Escape to cancel
   an active turn.
3. Exit with `/quit`. Use `openfrost-preview --continue` for the latest session
   or `/resume` for the project’s session picker. The exit message gives an
   exact `--session` command to run from the same project. `/archive` removes
   the session from the picker and preserves its JSONL in a sibling archive
   directory.

Each launch uses the real path of its working directory to identify the project.
The default data home is `~/.openfrost-preview`. Use `OPENFROST_PREVIEW_HOME` to
select another local directory. Earlier sessions retain their saved excerpts.
These sessions ask for consent before sharing history with a new provider or
endpoint. Declining keeps the draft in the composer. The preview reads provider
credentials and disables shell commands in their configuration. OpenFrost uses
Pi’s model runtime, packaged catalog, and terminal UI. The preview loads its
bundled commands and runs with tools disabled. Quit to release the project lock
before opening another preview for the same project. Recovery preserves damaged
headers in the project’s quarantine directory and keeps a backup of repaired
tails.

### Recall an earlier result

Ask your question in a fresh session. If the project's active history contains
a matching verified outcome, OpenFrost offers it along with its original
session, turn, and source fingerprint. The dialog names the destination and
offers to send the prompt with or without the recalled outcome. Escape keeps
the draft.

Recall uses verified outcomes already recorded in the project. It searches up to
256 recent active sessions within a read budget of 16 MiB.

Use the displayed `/recall-source <session-id> <turn-id>` command to inspect the
saved excerpt locally. The viewer displays control characters as escapes where
they could affect terminal rendering. The approved model request includes the
outcome and its provenance. Sessions containing recalled context ask before
sharing that history with a different provider or endpoint.

### Review and reuse a project skill

When OpenFrost finds an existing verified outcome, it can turn that outcome into
a draft procedure with a trigger, prerequisites, steps, a verification check,
and the source. Use `/skills` to inspect the draft and its saved evidence, then
approve or decline it. The workflow starts from outcomes recorded by earlier
previews.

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
