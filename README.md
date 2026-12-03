# OpenFrost

OpenFrost is a personal terminal agent for work across your projects. The active
implementation is built on Pi and lives on the `openfrost/pi-base` branch.

## Pi core preview

Core preview `0.1.0-preview.3` supports project-scoped sessions, streaming
responses, cancellation, and resuming saved work. You can attach a text file
with `/attach` and record a verified result with `/outcome`.

Follow the [build and install guide](https://github.com/ParasRana1729/openfrost/blob/5810345390c9f639766196d1f90c84895c1e6277/docs/openfrost-core-preview.md#build-and-pack-on-windows).
Once installed, run `openfrost-preview` from your project directory and
select a configured model with `/model`. To reopen the latest session for
that project, run `openfrost-preview --continue`.

Release-candidate verification and the real-work pilot are in progress.
Project learning, including recall across sessions and reusable skills, follows
core acceptance. [Product requirements](PRD.md) · [Implementation progress](progress.md)

## Classic OpenFrost

Classic OpenFrost lives on `main` and launches with `openfrost`. It is a
Windows-first local AI assistant for research, project
updates, and weekly planning. It turns requests and confirmed schedules into
saved, reviewable work. Projects scope source folders and approved context.
The terminal UI shows tasks, progress, results, memory, and approval requests.

### What it does

- **Research briefs:** search the public web and save a Markdown brief with
  sources, a recommendation, retrieval details, and open questions.
- **Project updates:** read bounded text and Markdown files inside folders you
  grant, then save an evidence-backed update with blockers and proposed next
  steps.
- **Weekly planning:** run a confirmed routine using a project's granted notes
  and recent saved updates. Review missed occurrences instead of replaying a
  backlog.
- **Approved memory:** review suggested facts before they enter future context.
  Global preferences and the active project's facts remain separate.
- **Report export:** approve the exact content and destination before OpenFrost
  creates a new Markdown file in a granted folder.
- **Recoverable tasks:** tasks queue durably; one agent run executes at a time,
  with cancellation, bounded limits, and review after interrupted work.

### What’s new & Control Center screenshots

Recent updates on `main` moved the Control Center to a native Rust terminal UI
(`apps/tui`, Ratatui + Crossterm) over the loopback API:

- **Glacier Ink TUI & Frost Owl:** animated Frost Owl boot screen, conversation-first
  **Assistant** stream with live SSE execution trees, GFM Markdown tables, bottom
  `❯` composer, `/` slash commands, `Tab` project scope cycling, `Shift+Tab` mode
  toggle, and `Ctrl+P` view switcher.
- **One-command launcher & self-update:** run `openfrost` to auto-start the local
  API and attach the TUI, manage background runs with `start`, `stop`, `status`,
  and `logs`, and pull/rebuild anytime with `openfrost update [--check]`.
- **Loopback trust without login friction:** local passwords, sessions, and CSRF
  screens are removed; the API binds strictly to `127.0.0.1` with strict `Origin`
  guards for browser requests.
- **Model selection & security hardening:** inline model editing (`m` in Settings),
  Windows DPAPI key storage, provider-key redaction in errors, NAT64 `64:ff9b::/96`
  SSRF filtering on `fetch_page`, secondary SQLite indexes, and Zod ↔ Rust contract
  parity tests in CI.

| Assistant stream & rendered report | Frost Owl boot & API startup |
| --- | --- |
| ![OpenFrost Assistant TUI stream and Markdown table](docs/screenshots/tui-assistant.png) | ![OpenFrost Frost Owl boot screen](docs/screenshots/tui-splash.png) |

| Tasks queue & export approvals | Provider, model & DPAPI settings |
| --- | --- |
| ![OpenFrost Tasks tab and pending export approval](docs/screenshots/tui-tasks.png) | ![OpenFrost Settings tab with Windows DPAPI key status](docs/screenshots/tui-settings.png) |

### Project status

The core workflows are implemented. Release hardening and validation are in
progress, and the one-working-week real-use evaluation remains open. The current
implementation redacts provider keys from errors and checks IPv4 addresses
embedded in the well-known NAT64 prefix `64:ff9b::/96` against private-address
rules.

OpenFrost is an actively developed v0.1 project. Research quality depends on
the configured model and search provider. Remaining release gates are tracked
in the [backlog](backlog/solo-rebuild.md).

### Security and privacy

- The API binds strictly to `127.0.0.1` loopback for single-user local access.
  Local auth (passwords, sessions, CSRF, and login screens) is removed: non-browser
  clients like the TUI connect directly over loopback, while browser clients are
  strictly guarded by an Origin check (foreign origins are rejected with 403).
- Provider keys are protected with Windows DPAPI for the current user. Store
  keys through **Settings**; they are not kept in plaintext configuration files.
- Folder access requires explicit grants. Reads are bounded and paths are
  checked against the granted root.
- Public web fetches validate addresses through DNS resolution and redirects.
  Source content is treated as untrusted data.
- Export creates a new file only after approval. OpenFrost does not overwrite or
  delete user files.
- Selected prompts, context, and source excerpts are sent to the configured
  model or search provider. Local storage does not mean offline processing.

The v0.1 scope excludes arbitrary shell access, browser or operating-system
control, remote access, and a plugin marketplace.

### Quick start

#### Requirements

- Windows with Node.js 24 (the workspace accepts Node.js 24–26)
- pnpm 10.34.7
- Rust (stable) for the TUI Control Center

Install pnpm if needed:

```sh
npm install --global pnpm@10.34.7
```

#### Quick install (PowerShell, recommended)

With Git, Node.js 24–26, pnpm 10.34.7, and Rust installed, run one command from
any Windows PowerShell terminal:

```powershell
irm https://raw.githubusercontent.com/ParasRana1729/openfrost/main/scripts/bootstrap.ps1 | iex
```

`scripts/bootstrap.ps1` clones (or fast-forwards) the repository into
`%USERPROFILE%\.openfrost\source` (override with `OPENFROST_REPO_DIR`), runs
`pnpm install --frozen-lockfile`, builds the local API, writes
`%USERPROFILE%\.openfrost\runtime.json`, and installs `openfrost.exe` to your
Cargo `bin` directory.

#### Install from an existing checkout

From the repository root, install dependencies once and install the `openfrost` CLI:

```powershell
pnpm install
pnpm run install:cli
```

(`.\scripts\install.ps1` builds the local API, records its path in
`%USERPROFILE%\.openfrost\runtime.json`, and installs `openfrost.exe` to your
Cargo `bin` directory.)

To update an existing install later, run `openfrost update` (see
[Updating](#updating) below) instead of repeating these steps.

Then launch the Control Center from any terminal:

```sh
openfrost
```

`openfrost` checks whether the local API is running on `127.0.0.1:8787`, starts
it in the background if needed, and opens the TUI. Closing the TUI leaves the
local API running so queued tasks and routines can finish. Useful lifecycle
commands:

```sh
openfrost status        # check local API health, PID, and log path
openfrost stop          # stop the background API started by openfrost
openfrost logs -n 100   # print recent background API logs
openfrost --no-spawn    # attach to an already-running API (e.g. `pnpm dev`)
```

#### Updating

```sh
openfrost update --check   # report whether a newer version is available
openfrost update           # pull, rebuild, and reinstall
```

`openfrost update` fast-forwards the source checkout the CLI was installed from
(recorded as `repoRoot` in `%USERPROFILE%\.openfrost\runtime.json`) on whatever
branch it has checked out (use `main` for releases), then runs
`pnpm install --frozen-lockfile` and `scripts/install.ps1`. If the background API
was running, it is stopped for the rebuild and restarted afterwards. It rebuilds
from the current checkout even when there are no new upstream commits, so
committed local changes are installed too. Notes:

- It refuses to run if the checkout has uncommitted changes to tracked files, or
  if the branch has no upstream.
- `--check` reports whether the checkout is behind its upstream; local commits
  ahead of the upstream are reported separately.
- The apply step is Windows-only for now (`--check` works anywhere). On Windows
  the running `openfrost.exe` is renamed to `openfrost.exe.old` so Cargo can
  replace it; the leftover is deleted on the next update.
- If the CLI can't find the checkout (stale or missing `runtime.json`), run
  `.\scripts\install.ps1` once from your repo, then retry.

#### Run from source (development)

If you want hot-reload while developing the API or landing page:

```sh
pnpm install
pnpm build
pnpm dev
```

Then attach the TUI in another terminal without auto-spawning a second API:

```sh
cargo run --manifest-path apps/tui/Cargo.toml -- --no-spawn
```

Launch the TUI, then choose a provider and add its key in **Settings** (no
local account creation or login is required). The API listens on
`127.0.0.1:8787`; the TUI talks to that API directly. The static landing page
(`apps/landing`) runs on port 3001 during development.

OpenRouter's hosted web search can incur charges separately from model tokens,
including when a free model is selected. Check provider pricing and account
limits before running research briefs.

### Data and configuration

By default, application data is stored in `%USERPROFILE%\.openfrost`:

- `db\openfrost.db` — tasks, runs, events, artifacts, approvals, routines, and
  indexes
- `secrets\` — DPAPI-protected provider keys
- `memory\` and `projects\` — approved Markdown memory and project
  instructions
- `runtime.json`, `api.pid`, and `logs\api.log` — local CLI runtime path,
  managed background API PID, and background API logs

Set `OPENFROST_HOME` to use another data directory. Database upgrades use
additive migrations and preserve existing data.

### Development checks

Run the same checks used by CI:

```sh
pnpm lint
pnpm test
pnpm build
```

Tests use Vitest and fake providers, so they do not require paid model calls.
On Windows, database tests also exercise real DPAPI round-trips. The TUI has
its own Rust test suite (`cargo test` in `apps/tui` or workspace-wide), also
free of paid calls. GitHub Actions runs the TypeScript and Rust checks on
`windows-latest`.

### Current limitations

- The one-working-week real-use evaluation remains open.
- Other locally configured NAT64 prefixes are not discovered automatically.
- Project deletion is not implemented.
- Memory retrieval uses file order within a fixed 6,000-character budget; it
  does not rank entries by relevance.
- There are no automated browser-based UI tests yet.

### Product site

The static marketing and source page lives in `apps/landing` and is published at
[https://parasrana1729.github.io/openfrost/](https://parasrana1729.github.io/openfrost/)
via `.github/workflows/deploy-landing.yml`. It runs on port 3001 during
development (`pnpm --filter @openfrost/landing dev`) and exports static files
into `apps/landing/out` on build. It showcases the latest TUI Control Center
screenshots, interactive workflow preview, and the PowerShell `irm | iex`
bootstrap command (`scripts/bootstrap.ps1`). Set `NEXT_PUBLIC_SITE_URL` (and
`NEXT_PUBLIC_BASE_PATH` when hosting under a subpath) before deployment so
Open Graph links, `robots.txt`, `sitemap.xml`, and image paths resolve cleanly.

### Repository map

```text
apps/tui                 Rust / Ratatui + Crossterm terminal Control Center
apps/landing             Static product and source landing page
apps/api                 Fastify loopback API and task worker
packages/domain          Shared Zod contracts
packages/db              SQLite, Drizzle migrations, DPAPI secret storage
packages/agent           Provider adapters, execution loop, bounded tools
docs/                    Product specification and developer guide
backlog/                  S00–S09 plan, acceptance criteria, and handoffs
```

## Project docs

- [Pi successor PRD](PRD.md)
- [Pi successor progress](progress.md)
- [Agent guidance and track routing](AGENTS.md)
- [Classic product one-pager](docs/product-one-pager.md)
- [Classic product specification](docs/ai-os-project-spec.md)
- [Classic S00–S09 backlog](backlog/solo-rebuild.md)
- [Classic developer guide](docs/AI_DEVELOPER_GUIDE.md)
- [Contributing](CONTRIBUTING.md)
