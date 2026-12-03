# OpenFrost

OpenFrost is a personal terminal agent for work across your projects. It builds
on [Pi v1.7.0](https://github.com/earendil-works/pi/tree/fb0fe823539f6d04850f6e34748c01f01f212e1f).

## Core preview

Build and install the preview using the [setup guide](docs/openfrost-core-preview.md#build-and-pack-on-windows).
Run `openfrost-preview` from your project directory and choose a configured
model with `/model`.

- Attach a text file with `/attach` and review the consent prompt before sharing it.
- Record a verified result with `/outcome` and open its evidence with `/sources`.
- Press Escape to cancel an active response. Use `openfrost-preview --continue`
  to reopen the latest session for the project.

The preview stores sessions in `~/.openfrost-preview`. Core release-candidate
verification and the real-work pilot are still open. Project recall and skill
learning follow core acceptance. [Product requirements](PRD.md) · [Implementation progress](progress.md)

## Development

Read [AGENTS.md](AGENTS.md) for repository guidance and the
[core preview guide](docs/openfrost-core-preview.md) for build and verification.
See [SECURITY.md](SECURITY.md) for private vulnerability reporting.
Upstream attribution and terms are in [LICENSE](LICENSE).
