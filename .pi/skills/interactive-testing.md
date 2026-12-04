---
name: interactive-testing
description: Test the installed OpenFrost terminal UI in an isolated tmux session.
---

# Testing OpenFrost with tmux

Install the candidate into a temporary prefix using the [core preview guide](../../docs/openfrost-core-preview.md#verify-the-package). Use an isolated `OPENFROST_PREVIEW_HOME` with the test provider configured. Run the installed command from a test project outside this checkout.

Use a dedicated tmux session to submit a fixture prompt, capture the reply, and confirm the expected saved status. Reopen the session to check history. Exercise cancellation, resize, and clean exit when the change affects terminal behavior. For release acceptance, follow the [release guide](../../docs/openfrost-release.md).
