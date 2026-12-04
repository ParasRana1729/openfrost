# OpenFrost

OpenFrost is an independent personal terminal agent for work across your
projects. Its codebase started from
[Pi v1.7.0](https://github.com/earendil-works/pi/tree/fb0fe823539f6d04850f6e34748c01f01f212e1f).

## Documentation

- [Product specification](PRD.md) defines core sessions, project learning, and the criteria for release.
- [Implementation progress](progress.md) tracks what works and which release checks remain open.
- [Preview guide](docs/openfrost-core-preview.md) explains how to build, install, and use the command.
- [Verification record](docs/openfrost-preview-verification.md) lists the artifacts tested and the results for each.

## Core preview

Build and install the preview using the
[setup guide](docs/openfrost-core-preview.md#build-and-pack-on-windows). Run
`openfrost-preview` from your project directory and choose a configured model
with `/model`.

- Ask a question or follow up in the composer. Press Escape to cancel a response.
- When an earlier verified result matches, choose whether to share it with
  the selected model.
- Use `/resume` to reopen a project session or `openfrost-preview --continue`
  to reopen the latest one.

The preview stores sessions in `~/.openfrost-preview`.

## Development

Read [AGENTS.md](AGENTS.md) for repository guidance,
[CONTRIBUTING.md](CONTRIBUTING.md) for the pull request workflow, and the
[core preview guide](docs/openfrost-core-preview.md) for build and verification
commands. See [SECURITY.md](SECURITY.md) for private vulnerability reporting.
Upstream attribution and terms are in [LICENSE](LICENSE).
