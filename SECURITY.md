# Security Policy

This document explains OpenFrost's security model, preview boundaries, and how to handle vulnerability reports.

## Security Model and Preview Context

OpenFrost runs with the permissions of the operating-system user account that launches it. For stronger isolation, run it in a container, virtual machine, or dedicated restricted account.

Current `openfrost-preview` (`0.1.0`) limitations and trust boundaries:

- The [release guide](docs/openfrost-release.md) lists the supported configuration.
- **No tool execution or ambient project loading:** `openfrost-preview` disables tool execution, disables shell commands in provider configuration, and skips ambient project discovery (such as workspace `AGENTS.md`, skills, prompts, themes, or extensions).
- **Local user trust boundary:** Local files writable by the user account are inside the same trust boundary as `openfrost-preview`. This includes `~/.openfrost-preview` (or `OPENFROST_PREVIEW_HOME`), `auth.json`, `models.json`, session JSONL transcripts, `skills.json`, environment variables, and workspace files. Reports requiring prior local write access to those paths are not security vulnerabilities unless they show how OpenFrost itself grants that write access or crosses an OS privilege boundary.
- **Plaintext local state and provider disclosure:** Session transcripts, verified outcomes, evidence excerpts, and drafted project skills are stored locally in plaintext JSONL/JSON under `~/.openfrost-preview` (or `OPENFROST_PREVIEW_HOME`). Prompts and user-confirmed recalled outcomes or approved skills are sent to the configured model provider. Redact credentials and sensitive data before pasting logs or recording outcomes with `/verify-outcome`.
- **Untrusted text and prompt injection:** Model responses, pasted logs, recalled outcomes, and project skill text are untrusted input and can influence model behavior. OpenFrost enforces user confirmation before sharing recalled outcomes, applying project skills, or switching providers/endpoints on sessions with recalled context, rather than attempting to sanitize away all prompt injection.

## Reporting a Vulnerability

GitHub private vulnerability reporting is not enabled on this repository, and there is no dedicated security email address.

- **Do not open a public GitHub issue or pull request** for security-sensitive reports, exploits, credentials, or private transcripts.
- **Contact the repository maintainer (`ParasRana1729`) privately** through their existing contact channels before disclosing sensitive details publicly.
- **Keep any public GitHub reports strictly nonsensitive:** if you open a public bug or package report, omit credentials, private data, and weaponized exploit details.

When reporting a vulnerability privately, please include:

- A description of the issue and its impact
- Minimal steps to reproduce or a proof of concept
- The affected file path, `openfrost-preview --version` output, release tag, or commit SHA, and OS/terminal/Node environment
- Any known mitigations

## Scope

In scope:

- `openfrost-preview` and OpenFrost release packages published from this repository (such as `openfrost-preview-*.tgz` on GitHub Releases)
- OpenFrost source code and packaging scripts in this repository

There is no hosted OpenFrost service or off-repository infrastructure operated by this project.

## Out of Scope

- Lack of a built-in OS sandbox or container
- Prompt injection or malicious output from models, pasted text, or locally stored outcomes/skills
- Reports requiring prior local ability to create, modify, delete, or replace files, symlinks, environment variables, shell startup files, or `~/.openfrost-preview` (`OPENFROST_PREVIEW_HOME`) state unless OpenFrost itself grants that access
- Issues caused by untrusted MITM proxies, intentionally weakened user configuration, or third-party model providers/endpoints
- Exposed third-party or user-controlled credentials (including secrets pasted into prompts, transcripts, or `/verify-outcome` evidence)
- Local resource exhaustion / denial-of-service claims requiring trusted local input or configuration
- User-approved actions (such as confirming recall, skill reuse, or provider switches) presented as vulnerabilities
- Code outside the OpenFrost release unless it affects the installed command or a published release artifact

## Notes for Reporters

Useful reports demonstrate a reproducible boundary bypass or integrity failure in `openfrost-preview` or its release artifacts. For dependency reports, include evidence that the dependency is shipped in `openfrost-preview` (or a published OpenFrost release tarball) and that the vulnerable code path is reachable.
