# 06 Restore reliable baseline package verification

Status: done. Unblocks acceptance in 04.

- [x] Diagnose the installed baseline smoke runner exiting with an unexpected request to `/` after the core scenario. Identify the caller and reproduce the failure. (Confirmed via saved core smoke evidence and product/SDK audit: `openfrost-preview` never requests `/`; `startProvider` failed `assertNoErrors()` when an external host loopback probe sent `GET /` to its ephemeral `127.0.0.1` port.)
- [x] Preserve provider request assertions and resolve the cause in the appropriate layer. Repeat the full installed smoke run under the conditions that exposed it. (`scripts/openfrost-preview-smoke.mjs` ignores unauthenticated, bodyless `GET`/`HEAD`/`OPTIONS` probes to `/` while keeping URL, method, auth/SDK header, and JSON assertions on actual provider traffic; verified with `scripts/openfrost-preview-smoke.test.mjs`, `npm run test:scripts`, `npm run check`, and a full `core`, `recall`, `recovery` installed smoke run.)
