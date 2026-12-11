# OpenFrost release

The supported configuration is Linux x86_64 with an interactive PTY or tmux
and Node 26.13.1. The release installs `openfrost-preview` and uses
`~/.openfrost-preview` or the directory set in `OPENFROST_PREVIEW_HOME`.

## Install or upgrade

Quit any running OpenFrost sessions before installing. If you use a custom
npm prefix, use it again when switching versions.

```bash
npm install -g --ignore-scripts --allow-remote=root https://github.com/ParasRana1729/openfrost/releases/latest/download/openfrost-preview.tgz
openfrost-preview --version
```

For a pinned and checksummed install, download `openfrost-preview-0.2.0.tgz`
and `SHA256SUMS` from
[OpenFrost 0.2.0](https://github.com/ParasRana1729/openfrost/releases/tag/openfrost-v0.2.0)
into the same directory.

```bash
sha256sum --ignore-missing --check SHA256SUMS &&
  npm install -g --ignore-scripts ./openfrost-preview-0.2.0.tgz
openfrost-preview --version
```

Run `openfrost-preview` from your project directory. Use `/model` to select a
configured model and `/resume` to reopen a saved session.

## Roll back

To return to 0.1.0, quit OpenFrost and back up your preview home before
switching.

```bash
preview_home="${OPENFROST_PREVIEW_HOME:-$HOME/.openfrost-preview}"
cp -a "$preview_home" "${preview_home}.backup-$(date +%Y%m%d-%H%M%S)"
```

Download `openfrost-preview-0.1.0.tgz` and its `SHA256SUMS` from
[OpenFrost 0.1.0](https://github.com/ParasRana1729/openfrost/releases/tag/openfrost-v0.1.0).
From that directory, verify the checksum and install into the same npm prefix.

```bash
sha256sum --ignore-missing --check SHA256SUMS &&
  npm install -g --ignore-scripts ./openfrost-preview-0.1.0.tgz
openfrost-preview --version
```

Return to the original project and reopen the session with `/resume`.
Reinstall 0.2.0 using the same prefix to return to the current release.

## Build and verify

From the repository root with Node 26.13.1 and npm 12.2.3:

```bash
npm ci --ignore-scripts
mkdir -p .artifacts packages/ai/src/providers/data
npm pack @earendil-works/pi-ai@1.7.0 --ignore-scripts --pack-destination .artifacts
tar -xzf .artifacts/earendil-works-pi-ai-1.7.0.tgz -C packages/ai/src/providers/data --strip-components 4 package/dist/providers/data
npm run check:model-data
npm run build:offline
npm run check
stage=$(node scripts/stage-openfrost-preview.mjs)
npm pack "$stage" --pack-destination .artifacts --ignore-scripts
```

Run the [installed preview checks](openfrost-core-preview.md#verify-the-package)
on the tarball. Run a live turn and resume it in tmux, and rehearse the
same-prefix upgrade and rollback before publishing. Record results in the
[verification record](openfrost-preview-verification.md).
