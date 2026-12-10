# OpenFrost product specification

OpenFrost is a personal terminal agent for work across projects. Its core preserves a conversation across interruptions. Its learning layer helps the user reuse a fix that worked in the same project. [Implementation progress](progress.md) · [Preview guide](docs/openfrost-core-preview.md)

## Problem Statement

A developer diagnoses a flaky build on Tuesday. On Wednesday, after a follow-up was interrupted, she needs the last saved answer and a clear account of where work stopped. A week later the same error appears in a fresh session. She wants the fix she verified, the evidence behind it, and confidence that it belongs to this project. Another project uses the same error message for a different failure.

## Solution

In the core preview, the developer starts `openfrost-preview` in her project, selects a model, pastes the relevant log text, and asks a question. The answer streams and is saved. If the terminal closes during her follow-up, she can use `/resume` to see the saved answer and the interrupted follow-up. She chooses whether to retry. If she cancels a turn herself, the session records it as canceled.

In a fresh session, a normal prompt can surface one existing **verified outcome**, a record of what worked linked to a saved answer and its evidence. The developer can open the original excerpt locally. She sees the proposed destination and chooses whether to send the outcome summary and its source references with her prompt.

After trying a saved answer, the developer runs `/verify-outcome`, describes what worked, pastes the evidence she checked, and confirms the result locally. OpenFrost ties the outcome to the saved answer. It can draft a **skill**, a reusable procedure with a trigger, prerequisites, steps, and a way to verify success. The owner reviews a version once and can reuse it on a matching task.

## User Stories

### Core preview

1. **C1.** As a first-time user, I want to install the command and choose a configured model, so that I can complete a first turn from my project directory.
2. **C1.** As a user with a missing or rejected credential, I want recovery instructions and my draft back, so that I can fix access and retry without retyping or exposing my key.
3. **C2.** As a developer, I want to see the answer stream and ask follow-ups in the same composer, so that I can work through a question with its conversation intact.
4. **C3.** As a keyboard user, I want to edit, paste multiline Unicode text, scroll, resize, and cancel during a stream, so that I stay in control of my input and reading position.
5. **C4.** As a user, I want to distinguish accepted, streaming, saved, canceled, interrupted, and failed turns, so that I know which answer will survive a restart.
6. **C4.** As a user returning after a crash, I want earlier saved answers preserved and each explicit retry recorded separately, so that reopening a session never silently repeats a request.
7. **C5.** As a returning user, I want to pick a project session by title and see its last saved answer and latest turn status, so that I can resume the right conversation.
8. **C5.** As a project owner, I want to archive a session, so that it leaves active history while its transcript remains available locally.
9. **C6.** As a project owner, I want to control which context reaches the provider, so that opening a directory cannot silently add files, instructions, or tools to my turn.
10. **C6.** As a user facing a provider or storage failure, I want a recovery action and an accurate save status, so that I can continue without losing track of acknowledged work.

### Project learning

11. **L1.** As a developer seeing a recurring error, I want a matching verified outcome from this project, so that I can recover the fix even in a fresh session.
12. **L1.** As the person deciding whether to reuse a fix, I want its original session, turn, and saved excerpt, so that I can inspect the evidence even if the file has changed.
13. **L1.** As a user, I want to see the model destination and choose whether to include the recalled result, so that I control what I disclose. I can also dismiss the choice and keep my draft.
14. **L2.** As a project owner, I want a reusable verified procedure to produce one reviewable draft with its source, so that I can check it before anyone relies on it.
15. **L3.** As a developer repeating a task, I want OpenFrost to select an approved skill and show its version, so that I can verify the result under ordinary turn permissions.
16. **L4.** As a skill owner, I want to inspect changes, edit, disable, or revert a version, so that an outdated procedure stops guiding future work and an update takes effect only after review.
17. **L4.** As a project owner, I want to forget a skill or remembered outcome and see which transcript is retained, so that I understand what remains on disk and what can be recalled again.
18. **L1.** As a developer who has verified a result, I want to record what worked and the evidence I checked against a saved turn, so that I can recall it in a later session.

## Implementation Decisions

- **Project and session.** Identify the project by its canonical working directory. Keep one authoritative versioned JSONL transcript per session in an isolated OpenFrost data home. Use stable references for projects, sessions, turns, outcomes, and source snapshots. Derive the session picker from local records. A project lock prevents competing writers.
- **Turn lifecycle.** Execution runs in the foreground and stops when the process closes. Only a durable commit earns the saved status. Preserve original bytes during repair. The app owns cancellation, timeouts, status, and skill activation.
- **Context.** An ordinary turn sends the bundled system prompt and conversation. Each opened session starts with file tools disabled. The user can enable project file reading or writing with `/permissions`. The preview disables shell commands and ambient project resource discovery. Ask before sending history containing file tool results, earlier attachments, or recalled context to a different provider or endpoint. Render untrusted text safely. Keep credentials out of transcripts, diagnostics, outcomes, and learning records.
- **Recall.** Search active project history locally and read-only, up to 256 recent sessions and 16 MiB of reads. Offer at most one user-confirmed outcome tied to a saved turn, assistant answer, and matching source fingerprint. Opening the excerpt is local. Approval sends the displayed outcome summary and provenance.
- **Recording.** Save one explicitly confirmed outcome per eligible turn. The latest user turn must have a durable saved answer. Store the user's result and pasted evidence with a fingerprint in the session transcript. Recording and drafting run locally. The evidence excerpt stays in local storage, and later sharing follows the recall and skill consent flow.
- **Skill lifecycle.** Draft outside the execution loop. Processing the same outcome twice produces one draft. A declined draft stays inactive. A proposed update leaves the approved version in force until review. Changed prerequisites require verification before reuse. Disabled versions leave retrieval. Forgetting an outcome excludes it from future learning. Any search index must be rebuildable from the authoritative records.
- **Core runtime and compatibility.** Reuse the core terminal editor, renderer, session picker, agent loop, and provider interfaces. Preserve license notices. Each change to core behavior needs a reason and a regression test, and releases must verify session compatibility.

## Testing Decisions

Accept behavior through the **installed `openfrost-preview` terminal**. Extend the existing packaged smoke test with its local fixture provider. Observe the screen, the exact provider request, and what survives a fresh process. Use a real provider for onboarding and answer quality. Record the build, OS, architecture, terminal, fixture, and results for each claimed combination. [Package verification instructions](docs/openfrost-core-preview.md#verify-the-package)

| Gate | Acceptance through the packaged terminal |
| --- | --- |
| C1, C2, C5 · First turn and return | Install into a clean account, ask, follow up, cancel, then reopen the correct conversation from populated history. A saved answer survives and reopening sends zero requests. Run six automated return visits on representative tasks. At least five must recover the correct answer and context unaided. Record fallbacks and reasons. Unresolved session loss, wrong-session history, or an unusable terminal blocks release. |
| C3 · Terminal behavior | During a 60-second stream over 1,000 transcript lines, measure at least 100 keystrokes and 30 cancels. Measure 30 warm launches. Exclude provider network time. Require p95 at or below 100 ms to visible edit, 250 ms to visible cancel acknowledgment, and 2 s to an editable prompt. Verify provider cancellation, exact Unicode and multiline input, cursor, focus, scroll position during resize from 120×40 to 80×24, legibility without color, and terminal restoration on exit and handled failure. |
| C4 · Session integrity | Terminate 20 times each at acceptance, mid-stream, immediately before commit, and immediately after commit. Add the tool-result boundary when tools are enabled. Also exercise concurrent open, a torn final record, and disk-full storage. Require zero lost acknowledged turns, duplicate submissions, or automatic replays. An explicit retry gets a distinct turn. |
| C6 · Context and recovery | Launch beside unselected documents and project configuration. Inspect the request and available tools. Exercise credential rejection, permission denial, offline provider, rate limiting, timeout, disk-full, read-only storage, and an unwritable preview home. Check the visible recovery action, accurate save status, safe rendering of control characters, and credential redaction. |
| L1 · Project recall | Seed two projects with the same symptom and conflicting verified fixes, plus failed, canceled, interrupted, and unverified attempts. Check the selected fix, exact excerpt, and source fingerprint. Compare sending with recall, sending without it, and dismissing with Escape. Opening evidence and declining a provider switch send zero requests. Lookup leaves the source histories intact. |
| L1 · Record a result | In the installed terminal, save a turn, resume it, decline a proposed verification, then confirm one result with multiline evidence. Assert zero model requests, a single durable outcome, matching evidence fingerprint, local inspection after restart, and one reviewable draft. Failed, canceled, interrupted, already verified, and forgotten turns cannot create new outcomes. Exercise rollback, explicit recall consent, and learning disabled. |
| L2–L4 · Skill lifecycle | Replay the same outcome twice and inspect the single draft. Reject a draft, approve a version, reuse it in a fresh session, change a prerequisite, and exercise edit, disable, revert, and forget. Check the version shown, permissions, and retained transcript. Compare recurring tasks with learning enabled and disabled for correctness, time to a verified result, repeated explanations, and unnecessary tool steps. Require a visible improvement and zero wrong-project recall, silent activation, or reuse of disabled versions. Repeat core regressions in both modes. |
| Public compatibility | The first public release supports verified Linux x86_64 PTY and tmux combinations. Verify clean install, a real turn, resume, upgrade, downgrade, and terminal cleanup from release artifacts. Test a second OS family before advertising cross-platform support. A previous build must reopen safely or offer versioned recovery that preserves newer work. |

## Linux Project Jobs

On Linux, `/jobs` runs background report reviews and priority questions with explicitly selected text files and local approval of the resulting feedback. [Project jobs guide](docs/openfrost-core-preview.md#review-reports-with-jobs-on-linux)

## Out of Scope

The earlier file-attachment workflow, cross-project skill promotion, broader tool access, voice, scheduled jobs, additional providers, and other interfaces remain outside the current scope.

## Further Notes

| Milestone | Exit decision |
| --- | --- |
| 0 · Establish the preview | Establish the preview command, isolated data home, and release channel. |
| 1 · Prove the core | Demonstrate durable turns, interruption, recovery, and provider denial through the packaged command. |
| 2 · Accept the core for learning development | The founder reviews the core and records a go or hold decision. Public release has its own production gates. |
| 3 · Prove project learning | Demonstrate scoped recall first, then automatic drafting, approved reuse, and owner controls. Compare the same recurring tasks with learning enabled and disabled. |
| 4 · Switch the public default | Publish the supported combinations and switching instructions, retain a known-good installer, and rehearse rollback before changing the default. |

The progress tracker records milestone decisions and open release checks. [Implementation progress](progress.md)
