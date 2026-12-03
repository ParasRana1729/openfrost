# GitHub Copilot Instructions for OpenFrost

Start with [AGENTS.md](../AGENTS.md) for track selection and repository instructions.

- **Pi successor:** Read [PRD.md](../PRD.md) and [progress.md](../progress.md), then work from branch `openfrost/pi-base` ([PR #68](https://github.com/ParasRana1729/openfrost/pull/68) merged) and follow that checkout's engineering instructions.
- **Classic OpenFrost on `main`:** Follow the Classic rules in [AGENTS.md](../AGENTS.md), [the Classic specification](../docs/ai-os-project-spec.md), and [the Classic backlog](../backlog/solo-rebuild.md).
- **Classic verification commands (`main`):** `pnpm lint && pnpm test && pnpm build` for the TypeScript workspace, and `cargo fmt --all -- --check && cargo clippy --all-targets -- -D warnings && cargo test && cargo build` in `apps/tui`.
