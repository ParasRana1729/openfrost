# OpenFrost product requirements

**A personal terminal agent built on a fork of Pi**

Founder review draft · 3 December 2026 · Owned by the OpenFrost founder

This PRD covers the Pi successor on `openfrost/pi-base`. The Classic implementation currently on `main` has its own [specification](docs/ai-os-project-spec.md) and backlog.

## 1. Product decision

OpenFrost is a personal AI OS for working across your projects from one terminal. Its defining job is to learn how work gets done. Frost recalls successful approaches across sessions, identifies when a past solution applies, and drafts reusable skills from work that actually succeeded.

The founder chose a fresh source fork of Pi. First prove the agent runtime, session durability and terminal experience. Then build the learning loop on those same records. The founder is the first user. The acceptance journey below is a recommended starting point and can be validated with any repeatable task that leaves evidence of success.

Pi supplies an interactive editor, streaming model integration and resumable sessions. OpenFrost owns the project boundary, the record of what worked, and the rules for turning that record into a skill. [Pi terminal](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/tui/README.md) · [Pi session lifecycle](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/coding-agent/docs/sdk.md)

## 2. The experience we are building

On Tuesday, Mira asks Frost to triage a flaky build using a selected log and the project’s runbook. Frost identifies the relevant failure, separates attempted fixes from the approach that worked, and links the evidence. Mira confirms the diagnosis and saves the outcome. A later follow-up is interrupted. On Wednesday she resumes and sees the saved result and the interrupted turn in their correct states. This is the core release test.

With the learning layer enabled, Frost can find that outcome in a fresh session for the same project. It drafts a skill with the trigger, prerequisites, successful steps, verification and a reference to the original session. Mira reviews and approves the draft once. At the next matching incident, Frost applies the skill within the active tool permissions and shows which version it used. When a prerequisite or the runbook changes, it asks for verification before relying on the old procedure. An unrelated project opens with its own history.

## 3. Release scope

| Delivery | User-facing promise | Boundary |
| --- | --- | --- |
| Core preview | Install, configure a provider, start a project-scoped session, use selected evidence, see progress, cancel, record a verified outcome and resume reliably. | Begin with the fork’s foreground interactive path and one verified provider/model combination. Closing ends active execution. Saved sessions outlive the process. Selected text and files are sufficient to exercise the first slice. |
| Learning preview | Recall a verified solution in a fresh session. Automatically draft a skill when a completed outcome has a reusable procedure. Review it once, then reuse the approved version in its project. | Keep retrieval scoped and bounded. Skills run through the same tool permissions as ordinary turns. Provide version history and controls to edit, disable and forget. |
| Later candidates | Cross-project skill promotion, broader tools, voice, scheduled work, more providers and other interfaces. | Expand when a real user job needs the capability. |

The shipped entry point defines the supported capabilities and resource discovery rules. The preview uses an isolated OpenFrost data home. Supported platforms follow actual package and terminal tests. Carrying over classic workflows or data is a separate product decision.

## 4. Requirements for the core

| ID | Requirement | How we accept it |
| --- | --- | --- |
| C1 | A new user can install the packaged command, select a credential source and reach a usable prompt. Before sending attached material, show the selected model/provider and what will be sent. | From a clean account, complete a first turn using the release package. A missing or rejected credential gives an actionable status, preserves the draft and never prints the key. |
| C2 | A turn belongs to a stable session. Show streaming feedback, the source being used, and the result. Support direct questions and follow-ups through the same composer. | Use a fixture with two plausible diagnoses and one verified result. A scripted provider receives only the chosen sources and relevant session context. In a live run, the answer identifies the supported diagnosis, links the relevant passage and acknowledges missing evidence. The user can open the excerpt that was actually supplied. |
| C3 | The user controls attention while the model streams. Editing, multiline paste, scrolling older output, cancel and resize remain available from the keyboard. | Paste mixed Unicode and multiline text, resize from 120×40 to 80×24, scroll upward and continue typing during a long answer. Check exact input, cursor and focus, scroll position and terminal restoration on normal exit and handled failures. Status is legible without color. |
| C4 | Show when a turn is accepted, streaming, saved, canceled, interrupted or failed. Reserve “saved” for a successful durable commit. Gate concurrent writes to the same session. | Cancel mid-stream, kill during save and open the same session twice. Previously acknowledged turns survive. Partial output is distinguishable. A second writer is blocked or offered a new session. Reopening never automatically resends an interrupted request. An explicit retry is recorded separately. |
| C5 | Returning to a session shows its title, last saved answer, latest run status and any user-confirmed outcome. Record the outcome with stable project, session and turn references plus its verification evidence. | Pick the session from a populated history and inspect the outcome and source. A canceled follow-up leaves the prior result intact. An assistant claim alone leaves the outcome unverified. |
| C6 | The shipped application owns its tool, context and persistence defaults. The user can inspect which sources and operations were used. | From a directory containing unselected documents and project configuration, launch the packaged app and inspect provider input and registered tools. Only authorized content and capabilities appear. Permission denial, offline provider, rate limit, timeout, disk-full and read-only storage each leave a visible recovery action. |

For the preview, attach explicit bounded text snapshots before submission. Persist the excerpt used, its label and a content fingerprint with the turn, and show that selected text enters saved history. Allow the user to remove a session. Source text is untrusted data. The terminal must render it without executing control sequences. Credentials stay outside transcripts, outcomes, diagnostics and learning records. Pi documents its normal resource discovery and the permissions available to tools and extensions, so the packaged OpenFrost launcher is the acceptance surface. [Pi security model](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/coding-agent/docs/security.md)

## 5. Architecture that supports the promise

| Component | Starting point | OpenFrost responsibility |
| --- | --- | --- |
| Terminal and composition | Fork Pi’s interactive entry point and use its editor, Markdown renderer, input handling and session picker. | Design the resume view, evidence navigation, outcome confirmation and failure feedback. Keep rendering dependent on session events and commands. Verify run behavior through a headless harness as well. |
| Execution and model | Use Pi’s session orchestration, agent loop and provider interface. | Own capability selection, bounded inputs, cancellation, timeouts and user-visible status. A model can suggest an outcome. The application owns saved status and changes to skill state. |
| Durable sessions | Begin with Pi’s session manager and versioned JSONL history under a separate OpenFrost data home. | Keep one authoritative transcript. Link source snapshots, outcomes and statuses by stable ID. Derive the recent-session view locally. If stock persistence fails C4, reproduce the failure and fix that boundary before adding a second storage system. |
| Project learning, after core acceptance | Add scoped outcome lookup and a versioned skill registry on top of stable project, session and turn IDs. | Start with simple local text lookup. Load a bounded set of cited outcomes and applicable approved skills. Rebuild any search index from authoritative records. Keep draft generation outside the execution loop and make duplicate generation for the same outcome harmless. |

Start with Pi **v1.7.0**, reviewed at commit **fb0fe823539f6d04850f6e34748c01f01f212e1f**. Fork its repository with history and license notices intact. Establish a reference build from that exact commit. Record OpenFrost patches to shared Pi packages with a reason and regression test. Before relying on the fork for daily work, rehearse integrating an upstream change on a candidate branch, rerun the release suite and show that the previous artifact can still recover compatible sessions. Review upstream releases monthly and when a relevant fix lands. [Pi source](https://github.com/earendil-works/pi/tree/fb0fe823539f6d04850f6e34748c01f01f212e1f) · [Session format](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/coding-agent/docs/session-format.md) · [License](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/LICENSE)

## 6. What qualifies as production-ready

All numbers below are proposed targets. Measure them on the same reference hardware and terminal with both stock Pi and the fork. Record OS, architecture, terminal, versions, fixture and observed results with the candidate build.

| Gate | Protocol | Pass condition |
| --- | --- | --- |
| Interactive response | On each advertised terminal, replay a fixed 60-second stream over a 1,000-line transcript. Measure at least 100 keystrokes and 30 cancel actions. Measure 30 warm launches with credentials already configured. Exclude provider network time from UI timings. | p95 key-to-visible-edit ≤100 ms, cancel-to-visible-ack ≤250 ms, warm launch to editable prompt ≤2 s. No dropped input or focus loss. Verify the provider receives cancellation with a controllable fake. |
| Session integrity | Inject termination at request acceptance, mid-stream, after tool result and immediately before/after final commit. Repeat each point 20 times. Also exercise a torn final record, disk-full and concurrent open. | Zero lost acknowledged turns or duplicated submissions. A damaged session retains its original bytes during repair. Interrupted work requires a user retry. |
| Install and compatibility | Choose the founder’s daily OS/architecture/terminal for the private pilot. Test another OS family before advertising portability. Publish the exact supported combinations. For each advertised one, run clean install, real provider call, resume, upgrade, downgrade and terminal cleanup from release artifacts. | Every advertised combination passes. A previous build either reads the session safely or offers a versioned recovery path preserving newer work. |
| Daily usefulness | Founder and two invited terminal users each complete two return visits on real work. Record whether each can locate the prior decision and evidence without retyping the brief. Also record fallbacks to another tool and the reason. | At least five of six return visits succeed unaided. Zero unresolved session loss, wrong-session evidence or unusable terminal states. A missed target leads to a scoped fix or revised hypothesis before promoting the core. |

Use deterministic fake providers for repeatable acceptance and a real model for answer quality and onboarding. Pilot users can record local observations and share them voluntarily. Hard reliability failures block promotion even when adoption targets pass. Platform and provider support are earned by tested releases. See [progress.md](progress.md) for verified results and open gates.

## 7. The project learning loop

A **session** records what happened. A **verified outcome** identifies what worked and the evidence behind it. A **skill** is a reusable procedure with a trigger, prerequisites, steps and a way to verify success. This is the recommended interpretation of the Hermes inspiration. [Hermes persistent memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [Hermes sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions)

| ID | Requirement | Proof |
| --- | --- | --- |
| L1 | Recall relevant verified outcomes in a fresh session, within the active project. Show the source session and verification evidence. | Use two projects with similar symptoms and different fixes. The fresh session finds the correct project’s outcome and links the exact source. Failed and interrupted attempts remain visible as history with their original status. |
| L2 | Automatically draft a skill when a verified outcome contains a reusable procedure. Include its trigger, prerequisites, steps, verification and provenance. Show what changed when proposing an update to an existing skill. | A successful reusable fixture produces one draft, even when processed twice. Canceled, failed and unverified fixtures produce no active skill. A declined draft stays inactive. |
| L3 | The owner approves a version once. Frost can select it on a later matching request in that project and disclose the version used. Tool execution still requires the same permissions as any other turn. | On a fresh matching task, use the approved version and verify success. A skill that requests an unavailable tool stays within the normal capability boundary. |
| L4 | The owner can edit, disable, revert or forget a skill or remembered outcome. A detected mismatch flags a skill for review. A proposed update preserves the current approved version until review. | Change a prerequisite and confirm Frost flags the mismatch and verifies before proceeding. Disabling a version removes it from future retrieval. Forgetting an outcome removes its searchable copy and excludes it from future learning. If the underlying transcript is retained, the UI explains the difference. |

**Learning release gate.** Replay the same recurring tasks in fresh sessions with learning enabled and disabled. Compare time to a verified result, repeated explanations, unnecessary tool steps and correctness. Require a visible improvement on representative work, along with zero wrong-project recall, silent activation or use of disabled versions. Keep outcomes and skills inspectable in the terminal during the pilot.

## 8. Transition and delivery

| Milestone | Deliverable and exit decision |
| --- | --- |
| 0 · Establish the fork | Create the successor fork under its own development identity. Validate the pinned Pi build and capture baseline terminal timings and the reference journey. Record exactly how the upstream build and unchanged session path behave. Choose the pilot OS/terminal, one provider/model and consenting testers. OpenFrost can run alongside classic OpenFrost and stock Pi using a distinct preview command, data home and release channel. |
| 1 · Prove the core | Deliver C1–C6 for the triage scenario. Establish stable project, session and turn IDs and write one verified outcome. Run the interruption, persistence and denial cases through the shipped entry point. |
| 2 · Core release candidate | Distribute a packaged preview, exercise upgrade and rollback, run the terminal matrix and complete the return-visit pilot. Publish observed results and limitations. The founder makes a go/hold decision against section 6. |
| 3 · Add the learning layer | After core acceptance, deliver L1, then L2–L4. Prove recall before automatic drafting. Run the paired trials and repeat core regressions with learning enabled and disabled. |
| 4 · Switch the public default | Choose the supported target matrix, publish the release and switching instructions, and retain a known-good installer. Inventory any classic data people need. Restore access through a tested explicit import or a documented way to reopen classic data. Change the default command/channel only after that decision and a rollback rehearsal. |

Classic code is available for reference. Its continued use requires a current user need and a simpler implementation than the fork provides. A preview starts with a fresh home. Any later importer should act on a copy, report what was imported or skipped, survive retries and retain the originals. A release rollback preserves sessions created by the newer build separately if their format moved forward. Retiring the Classic implementation is a separate owner decision.

## 9. First implementation tickets

1. **Baseline the source fork.** Fork the pinned release, preserve upstream history and set up an independent preview command and data home. Record the stock Pi startup, streaming, cancel and relaunch behavior. Run the upstream checks that apply to the packaged path.
2. **Prove durable sessions.** Through the actual preview command, stream one response from a deterministic provider, cancel a follow-up and reopen the same session. Inject a crash at the save boundary. Persist a confirmed outcome and prove it still points to the right turn and evidence after relaunch. This ticket gives future learning a trustworthy source record.
3. **Prove recall in a fresh session.** Index confirmed outcomes for a project and use one prior solution in a new session. Add a second project with a conflicting solution to verify isolation. Measure the result against a fresh session with learning disabled.
4. **Prove one skill from draft to reuse.** Automatically draft a checklist from the successful run, show it for review, approve it and use that version on a repeat task. Exercise stale prerequisites and disablement before broadening discovery or tools.

Evaluate the fork against the same task in stock Pi. The learning experience earns its place when users reuse correct project knowledge with fewer reminders or repeated steps. Keep downstream patches small and rehearse an upstream update before expanding the surface. A real recurring task from the founder can replace the build-triage fixture during the pilot.
