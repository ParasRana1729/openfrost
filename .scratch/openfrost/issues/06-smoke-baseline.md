# 06 Restore reliable baseline package verification

Status: ready. Independent of skill drafting. Blocks acceptance in 04.

- [ ] Diagnose the installed baseline smoke runner exiting with an unexpected request to `/` after the core scenario. Identify the caller and reproduce the failure.
- [ ] Preserve provider request assertions and resolve the cause in the appropriate layer. Repeat the full installed smoke run under the conditions that exposed it.
