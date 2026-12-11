# OpenFrost

OpenFrost is an independent personal terminal agent for work across your
projects.

Open [the interactive showcase](docs/index.html) in a browser from a local
checkout to try a background report review with sample files.

## Demo

[![Watch the OpenFrost demo in Focus Dark](docs/showcase/openfrost-focus.jpg)](https://cdn.jsdelivr.net/gh/ParasRana1729/openfrost@main/docs/showcase/openfrost-focus.mp4)

The 53-second demo shows outcome approval, recall, and a background report
review in the Linux development preview. [Download the MP4](docs/showcase/openfrost-focus.mp4).

## Documentation

- [Product specification](PRD.md) defines core sessions, project learning, and the criteria for release.
- [Implementation progress](progress.md) tracks what works and which release checks remain open.
- [Preview guide](docs/openfrost-core-preview.md) explains how to build, install, and use the command.
- [Verification record](docs/openfrost-preview-verification.md) lists the artifacts tested and the results for each.

## Install OpenFrost

OpenFrost 0.1.0 supports Linux x86_64 in an interactive PTY or tmux. See the
[install and rollback guide](docs/openfrost-release.md) for the verified
installer and checksum. Run `openfrost-preview` from your project directory
and choose a configured model with `/model`.

- Ask a question or follow up in the composer. Press Escape to cancel a response.
- After checking a saved answer, use `/verify-outcome` to record what worked.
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
License terms and copyright notices are in [LICENSE](LICENSE).
