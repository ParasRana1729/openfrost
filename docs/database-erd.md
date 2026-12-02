# OpenFrost database entity–relationship diagram

OpenFrost stores tasks, runs, saved reports, and approval history in SQLite at
`%USERPROFILE%\.openfrost\db\openfrost.db`. The four detail views cover all 18 application
tables and their columns through migration `0006_indexes`, which adds eight
non-unique query indexes.
See the [Drizzle schema](../packages/db/src/schema.ts) and [SQL migrations](../packages/db/drizzle/).

## Database overview

Each line names a foreign key on the child table. Read `tasks ||--o{ agent_runs`
as “a task can have zero or more runs, and every run belongs to exactly one task.”
SQLite enforces all six relationships when the app opens the database.

```mermaid
---
config:
  er:
    nodeSpacing: 22
    rankSpacing: 45
---
erDiagram
    projects ||--o{ project_folder_grants : project_id
    projects ||--o{ routines : project_id
    routines ||--o{ routine_occurrences : routine_id
    tasks ||--o{ agent_runs : task_id
    conversations ||--o{ messages : conversation_id
    users ||--o{ sessions : user_id
```

The tables `artifacts`, `events`, `approvals`, `export_destinations`,
`memory_proposals`, `memory_entries`, `memory_files`, and `app_state` have no
incoming or outgoing foreign keys. Their columns appear in the detail views below.

In the detail views, solid lines are SQLite foreign keys. Dashed lines show how
the application follows IDs. Their labels name the column on the referencing
table, and their cardinalities describe application usage. `PK` marks a primary
key, `FK` a foreign key, and `UK` a unique key. A column marked `nullable` can
hold SQL `NULL`. Other columns are required. Repeated tables may show a subset
of their columns after their first full definition.

## Tasks, runs, and exports

A task keeps its latest run and result IDs. Each run also points back to its
task, so earlier attempts remain discoverable. A report and the tasks that
export it can share the same result artifact. An export approval records the
source artifact, destination ID and path, filename, and content hash. This lets
the approval history retain the proposed destination after a grant is revoked.

```mermaid
erDiagram
    projects {
        text id PK
        text name
        text instructions "nullable"
        text created_at
        text updated_at
    }
    project_folder_grants {
        text id PK
        text project_id FK
        text path
        text created_at
    }
    tasks {
        text id PK
        text title
        text request
        text constraints "nullable"
        text starting_urls "nullable"
        text project_id "nullable"
        text kind
        text export_args "nullable"
        text routine_id "nullable"
        text state
        integer attempt_count
        text last_run_id "nullable"
        text result_artifact_id "nullable"
        text error "nullable"
        text created_at
        text updated_at
    }
    agent_runs {
        text id PK
        text task_id FK
        integer attempt
        text state
        text started_at
        text ended_at "nullable"
        text usage_json "nullable"
        text failure_json "nullable"
    }
    artifacts {
        text id PK
        text task_id "nullable"
        text kind
        text markdown
        text created_at
    }
    events {
        integer id PK
        text type
        text task_id "nullable"
        text run_id "nullable"
        text payload_json
        text created_at
    }
    export_destinations {
        text id PK
        text path
        text created_at
    }
    approvals {
        text id PK
        text task_id
        text run_id
        text action
        text artifact_id
        text destination_id
        text destination_path
        text filename
        text content_sha256
        text risk_tier
        text state
        text requested_at
        text expires_at
        text decided_at "nullable"
        text executed_at "nullable"
        text outcome_json "nullable"
        text refusal_reason "nullable"
    }

    projects ||--o{ project_folder_grants : "project_id"
    tasks ||--o{ agent_runs : "task_id"

    projects |o..o{ tasks : "project_id"
    agent_runs |o..o| tasks : "last_run_id"
    tasks |o..o{ artifacts : "task_id"
    artifacts |o..o{ tasks : "result_artifact_id"
    tasks |o..o{ events : "task_id"
    agent_runs |o..o{ events : "run_id"
    tasks ||..o{ approvals : "task_id"
    agent_runs ||..o{ approvals : "run_id"
    artifacts ||..o{ approvals : "artifact_id"
    export_destinations |o..o{ approvals : "destination_id"
```

## Weekly planning

Each routine belongs to a project. The pair `(routine_id, occurrence_key)`
is unique, allowing different routines to use the same local date while
preventing duplicate occurrences of one routine. An occurrence can exist before
it has a task. Dispatched tasks keep their routine ID after routine removal.

```mermaid
erDiagram
    projects {
        text id PK
        text name
        text instructions "nullable"
        text created_at
        text updated_at
    }
    routines {
        text id PK
        text name
        text project_id FK
        text timezone
        text schedule_json
        text template_json
        text state
        text window_start_at
        text last_occurrence_key "nullable"
        text last_occurrence_at "nullable"
        text created_at
        text updated_at
    }
    routine_occurrences {
        text id PK
        text routine_id FK, UK "composite"
        text occurrence_key UK "composite"
        text scheduled_for
        text state
        text task_id "nullable"
        text reason "nullable"
        text created_at
        text updated_at
        text decided_at "nullable"
    }
    tasks {
        text id PK
        text project_id "nullable"
        text kind
        text routine_id "nullable"
        text state
        text created_at
        text updated_at
    }

    projects ||--o{ routines : "project_id"
    routines ||--o{ routine_occurrences : "routine_id"

    projects |o..o{ tasks : "project_id"
    routines |o..o{ tasks : "routine_id"
    tasks |o..o| routine_occurrences : "task_id"
```

## Memory

Under the OpenFrost home directory (by default `%USERPROFILE%\.openfrost`),
approved text lives in `memory/owner.md` or `projects/<project-id>/memory.md`.
SQLite holds proposals, provenance, and a rebuildable index. After a decision,
the proposal’s text is cleared. Each indexed entry's `file_key` identifies its
file, and `memory_files.sha256` records the version last indexed.

```mermaid
erDiagram
    projects {
        text id PK
        text name
    }
    agent_runs {
        text id PK
        text task_id FK
    }
    memory_proposals {
        text id PK
        text scope
        text project_id "nullable"
        text content "nullable"
        text source_json
        text source_run_id "nullable"
        text state
        text proposed_at
        text decided_at "nullable"
        text memory_entry_id "nullable"
        text proposed_content_sha256
        text decided_content_sha256 "nullable"
    }
    memory_entries {
        text id PK
        text file_key
        text scope
        text project_id "nullable"
        text source_json
        text created_at
        text updated_at
        text content_sha256
    }
    memory_files {
        text key PK
        text scope
        text project_id "nullable"
        text path
        text sha256 "nullable"
        text synced_at
    }

    projects |o..o{ memory_proposals : "project_id"
    agent_runs |o..o{ memory_proposals : "source_run_id"
    memory_entries |o..o| memory_proposals : "memory_entry_id"
    memory_files ||..o{ memory_entries : "file_key"
    projects |o..o{ memory_entries : "project_id"
    projects |o..o| memory_files : "project_id"
```

## Conversations, settings, and legacy authentication

A conversation may carry a project ID. Each message must belong to one
conversation. The retained `users` and `sessions` tables describe the former
login flow. The current API uses loopback binding and browser Origin checks.
`app_state` holds non-secret settings and runtime flags. Provider keys live
in DPAPI-protected files at `secrets/provider-<provider>-key.bin` under the
OpenFrost home directory.

```mermaid
erDiagram
    app_state {
        text key PK
        text value
    }
    projects {
        text id PK
        text name
    }
    conversations {
        text id PK
        text title
        text project_id "nullable"
        text created_at
    }
    messages {
        text id PK
        text conversation_id FK
        text role
        text content
        text created_at
    }
    users {
        text id PK
        text username UK
        text password_hash
        text created_at
    }
    sessions {
        text id PK
        text user_id FK
        text csrf_token
        text created_at
        text last_seen_at
        text expires_at
    }

    conversations ||--o{ messages : "conversation_id"
    users ||--o{ sessions : "user_id"

    projects |o..o{ conversations : "project_id"
```

Task `export_args` stores the artifact ID, destination ID, and filename together
as JSON. Memory provenance in `source_json` can carry task or artifact IDs.
SQLite treats these payloads as text. The application interprets them through
the [export arguments](../packages/domain/src/approval.ts) and
[memory contracts](../packages/domain/src/memory.ts).
