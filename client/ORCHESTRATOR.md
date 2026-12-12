# Orchestrator mode

In the Command Room, turn on **Modo Orquestador** next to the microphone on a Codex, Claude or Gemini pane. The microphone stays independent. Expand **Orchestrator** above the panes to see that project's mailbox. Select a coordinator if there is more than one.

A useful request is “Reproduce the overnight duration bug, ask another model to challenge the diagnosis, make one patch and show me the four test results.” Give the coordinator the files it may change, acceptance criteria and limits. It can solve small problems itself. Only the coordinator integrates workers' changes.

## Working with the board

- Select an assignment for its requested model and effort, reported model when available, attempt, last signal, dependencies, evidence and events. A running process does not confirm a model. An unavailable model can require a new assignment.
- **Open question** focuses the worker. Answer trust, login and approval prompts yourself. Workers use their own provider accounts. Gemini and Codex can use session trust in the project where supported. Claude has pre-approved editing limited to the mailbox replies folder. Check **Worker permissions** for the scope.
- **Pause dispatch** holds new work and withdraws queued assignments where possible. Running workers continue, replies are collected and explicit stops still apply. **Resume dispatch** releases waiting work. Switching the mode off stops tracking until it is turned back on. Neither action kills the other panes.
- **Retry delivery** is offered only after three failed attempts with evidence that input did not start. If input may have reached a pane, inspect it before acting. Automatic input stops on a question, including between paste and Enter. A write acknowledgement does not show that a model understood the assignment.
- **Prepare handover** writes a local summary in `handoffs/`. It sends nothing. If a replacement fails, **Restore attempt** can reopen the previous conversation with its saved settings and no repeated assignment.
- **Stop failed attempt** is available when the previous worker has exited, the replacement never started and there is no conversation to restore. Check all queued tasks for this role before confirming. The board publishes a numbered stop, keeps both attempts and their files, and releases the reservation. The coordinator can then request new work with a higher number.
- **Stop worker** asks for confirmation. It closes the identified process and cancels earlier unfinished assignments for that role, including work on disk. Existing replies are retained. A pending restore, uncertain write or unconfirmed process exit keeps the slot reserved. Check the pane and restore queue before retrying.

The board updates from the main process. `status.md` uses the same data. The default limit is eight workers per mailbox, subject to memory admission. A stalled worker is reported after five minutes of silence. A long-running assignment is reported after an hour. Neither warning closes a pane.

**Waiting for memory** keeps the assignment and its dependents queued. Once capacity returns, ATHENA checks the task and any later stop again before starting a worker. You can pause dispatch while waiting. If a launch might already have reached the terminal, inspect its pane before retrying.

## File protocol

The coordinator receives the location of `.athena/orchestrator/<mailbox>/README.md` with instructions for the current project. Use a hidden temporary file in the same folder and rename it into place after writing. Keep admitted files immutable. Never store credentials or transcripts in summaries.

1. Publish `brief.json` before assigning work. Use short strings and one integrator.

   ```json
   {
     "objective": "Fix elapsed minutes across midnight",
     "limits": "Only the time module and its tests",
     "acceptance": "Next day 45, daytime 90, earlier same day error, equal times zero",
     "integrator": "coordinator"
   }
   ```

2. Write `tasks/01-codex-review.md`. Start at two digits and increase the number for each new assignment. The provider and role identify a worker within this mailbox, independent of the pane title. Two roles can use the same provider.

   ```text
   protocol: 2
   model: default
   effort: medium
   objective: Reproduce the overnight interval
   ---
   Read only. Measure 23:30 to 00:15 on the following day and an earlier finish on the same day.
   ```

   Choose `low`, `medium`, `high`, `xhigh` or `max` according to the provider and difficulty. A model or effort change requests a restart on the known conversation. `fresh: true` explicitly asks for a successor with file context. ATHENA checks startup and memory availability before closing the current worker. A process can still fail to start after this check.

   To stop a role, publish a separate numbered file containing only `stop: true`. Protocol 2 rejects a stop combined with work headers or prompt text. A stop only covers earlier numbers for that role. For example, if task 03 is running or its message is already queued, a late stop 02 is marked **Obsolete stop**. A stop 04 can close that worker. Task 05 remains eligible after the stop. Use the same numbering rule to cancel a failed replacement.

   Use `edits: src/time.ts, tests/time.ts` for a designated editor. Omit it for read-only work. The scheduler checks declared overlaps across active mailboxes of the same project in this app process. This coordinates cooperating workers. It grants no filesystem permissions and cannot police undeclared edits.

   `context-from: codex-review` passes prior files and prepared notes immediately. `depends-on: 01-codex-review.md` requires a complete, usable result before dispatch. Multiple references are comma-separated. Use exact filenames. Missing results, cancellations, conflicting reviews, insufficient evidence and cycles appear on the board. Resolve the cause and use a new number for a refused task.

3. The worker publishes `replies/01-codex-review.md` with one line per field and the exact marker supplied at launch. Replace the example attempt with the value in the assignment.

   ```text
   Conclusion: The implementation discarded the date
   Evidence: Next-day 00:15 minus 23:30 gave -1395
   Files: src/time.ts
   Tests: Reproduced -1395 in the overnight example
   Blockers: none
   <!-- athena:complete 01-codex-review.md 0123456789abcdef01234567 -->
   ```

4. Independently check the evidence. Write `reviews/01-codex-review.md.json` using the attempt and SHA-256 from `status.md`.

   ```json
   {
     "attempt": "0123456789abcdef01234567",
     "sha256": "<digest of the exact reply including its marker>",
     "verdict": "accept",
     "decision": "Calculate with both calendar dates",
     "verification": "Independent reproduction returned -1395 for the overnight case"
   }
   ```

   Use `reject` for a disproved claim or a blocked change you have decided to discard. Identify the exact reply and document the independent check. Rejection releases that edit scope without verifying the result or satisfying any dependencies. For contradictory diagnoses, record `conflict`, ask for a distinguishing check and include the observed difference as `discriminatingTest` with the final verdict. For example, wrapping every negative difference produces 1350 minutes for an earlier same-day finish that should be invalid.

   **Verified** records the coordinator's independent check of a specific result. ATHENA checks identity, completeness, decisions and consistency. It never executes a test command from a reply. Changes to the task, plan, evidence or a required source can invalidate verification. Read `outcome.md` for work, checks, risks and decisions needed from the user.

### One Windows PowerShell call per file

From the project root, use the three PowerShell blocks in the mailbox `README.md`. ATHENA supplies the absolute path of its own `scripts\Publish-Athena.ps1` in development or `resources\scripts\Publish-Athena.ps1` in an installation. Never run a namesake from the open project or search `PATH`. The following examples use Windows PowerShell 5.1. Set `$publish` and `$box` to the path and eight-character ID shown for this mailbox, then choose an unused task number.

```powershell
$publish = 'C:\Program Files\ATHENA\resources\scripts\Publish-Athena.ps1'
$box = 'acf10102'
& $publish -Mailbox $box -Kind brief -Text '{"objective":"Check elapsed time","limits":"Calendar only","acceptance":"Verify a 45 minute interval","integrator":"coordinator"}'
```

Publish `tasks/01-codex-review.md` in one call. Keep the closing `'@` at the start of its line. For arbitrary content, pass the complete string as `-Text $text`. Never evaluate text from a task or reply as PowerShell code.

```powershell
& $publish -Mailbox $box -Kind task -Task '01-codex-review.md' -Text @'
protocol: 2
model: default
effort: medium
---
Read only. Check the interval from 23:30 to 00:15 the next day.
'@
```

After independently checking the result, replace `<attempt>` and `<hash>` with the current values from `status.md`. Record the actual verdict and evidence in `reviews/01-codex-review.md.json`.

```powershell
& $publish -Mailbox $box -Kind review -Task '01-codex-review.md' -Text '{"attempt":"<attempt>","sha256":"<hash>","verdict":"accept","decision":"Use both dates","verification":"Independent run measured 45 minutes"}'
```

The helper writes UTF-8 without a BOM, flushes a unique `.publish-*.tmp` beside the destination and renames it atomically. Use `-Replace` only to correct an existing brief or review. Tasks can never be overwritten. For a stop, use a higher number for the same role and `-Text 'stop: true'`. On other systems or when the helper is missing, use the same temporary file, flush, close and atomic rename procedure. Never stream directly to the final name. A valid task prefix can already trigger dispatch. Only replies use a completion marker. If access is blocked, report the error to the user and keep the existing permissions and execution policy.

## Recovery and compatibility

Each task and reply can contain up to 1 MiB (1,048,576 bytes). Each review and `brief.json` can contain up to 16 KiB. For a size warning, select the affected file on the board or find its row in `status.md`. Check the named file in `tasks/`, `replies/` or `reviews/`. Its contents are preserved. Other roles, pause and explicit stops remain available. A problem in the shared brief holds all new work.

Keep a copy of the original. Publish an unread task or unfinished result within the limit using an atomic rename. For an admitted task or a previously reviewed result, restore the original bytes. Changed evidence loses verification. Dependent work waits for a usable result, including after reopening. If the original is lost, review the affected work and issue a new numbered assignment.

An unavailable drive, unsafe path or unexpected checkpoint change suspends dispatch for the whole mailbox. The board shows the hold. ATHENA can update `status.md` only when the project and output path are accessible and safe. Reconnect the original project and check its files. If the state is in doubt, keep all copies and turn tracking off before repairing it.

On reopening, allow time for provider identities and unavailable drives to return. A role waiting for its conversation stays reserved. Resolve provider access or reconnect the project and retry restoring the saved panes. If the board shows an uncertain delivery, inspect the pane and files before assigning anything further. A recovery hint can go to the same conversation once.

ATHENA rechecks the task, brief and required results before a reminder or retry. If they change, it holds the assignment and tries to withdraw any queued input. Restore the original files to continue, or inspect the worker and stop the old assignment before issuing a new one. Running work and text already written cannot be recalled.

The reader accepts v1 tasks and preserves a migrated checkpoint as `state.json.v1`. Legacy replies remain provisional. They cannot verify a task or satisfy a result dependency. Late replies remain available for inspection. Use new protocol 2 assignments to obtain verifiable results.

Open **Legacy v1** on the board to inspect earlier replies. In mixed mailboxes the board opens on the current work. The verification count excludes v1 assignments, including replies imported before this change, and cancelled or rolled-back attempts. Unreadable incoming assignments still count until ATHENA can classify them. Check file warnings before relying on the total.

ATHENA keeps `state.json.bak` and preserves unreadable primary state as `state.rejected-<hash>.json`. Unknown formats, conflicting mailbox identities or missing trustworthy checkpoints pause recovery. Keep the whole mailbox, including replies, before manually repairing it with tracking off. Never copy a state file between mailboxes. When comparing an older client, use a separate test project to avoid replaying a newer mailbox.

## Local checks

With the client dependencies and Chromium already available, run `npm run test:electron` in `client` for engine, transport and recovery tests. Run `npm run test:chat-ui -- orchestrator-board.spec.ts` for interactive board coverage. The tests use synthetic providers and temporary workspaces.
