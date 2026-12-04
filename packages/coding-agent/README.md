# OpenFrost coding agent

This workspace package contains the session runtime, interactive terminal UI,
and `openfrost-preview` entry point. See the [release guide](../../docs/openfrost-release.md)
for installation and the [core preview guide](../../docs/openfrost-core-preview.md)
for build, usage, and verification.

## Development interfaces

- [TypeScript SDK](docs/sdk.md) for embedding the session runtime.
- [RPC](docs/rpc.md) and [command-line modes](docs/cli.md) for integrations with
  the standalone development CLI.
- [Extensions](docs/extensions.md), [skills](docs/skills.md),
  [prompt templates](docs/prompt-templates.md), and [themes](docs/themes.md)
  for developing and testing the shared runtime.

The packaged preview surface is documented in the [product specification](../../PRD.md).
See [CONTRIBUTING.md](../../CONTRIBUTING.md) for the pull request workflow and
[LICENSE](../../LICENSE) for license terms and copyright notices.
