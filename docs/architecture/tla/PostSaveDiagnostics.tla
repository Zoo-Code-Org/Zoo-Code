---- MODULE PostSaveDiagnostics ----
\* Subsystem: async post-save diagnostics on the chat-diff save path.
\* Owner PR #1403 (L1, first writer; built on #1395, closes #1396).

\* Source DiffViewProvider.saveDirectly is ON main (src/integrations/editor/DiffViewProvider.ts).
\* Branch-only source: the async post-save tail, feat/async-save-diagnostics-l1 @ a95a23f4d5.

\* Lifecycle: the owner PR touches src/core/task/Task.ts, so pnpm lifecycle:model-check stands (folder rule 2).
\* Source: the save path (saveDirectly resolves immediately) and the async post-save diagnostics tail

\* (the getDiagnostics poll).
\* Sink: the chat-diff diagnostic display for the saved version.

\* F1: the save result waits on the LSP settle again, so the tail completes while the save is unresolved.
\* F2: the tail diagnoses a version the file moved past, so the display names stale content.

\* Invariants: F1 SaveResolvesBeforeTail; F2 TailReportsCommittedVersion.
\* EXPECTED: base cfg passes clean; TailBeforeSave violates SaveResolvesBeforeTail; TailNeverSuperseded

\* violates TailReportsCommittedVersion; state counts in the tens; null result beyond F1-F2.
\* Configs: carrier pattern (p1918 style), Mode default, MC module. PostSaveDiagnostics.cfg (Mode=Fixed,

\* must pass) plus .TailBeforeSave, .TailNeverSuperseded.
\* Oracles: the LSP settle time (writeDelayMs) and the getDiagnostics poll; the save resolves immediately.

\* Not modeled: the pre/post diagnostic diff and multi-file edit overlap.
\* Ratchet: 1 covered, 2 added, 1 gap; one review round recorded (PR #2966).

\* Added: save acceptance, settle, and resolve are separate events (PRRT_kwDOSK-bwM7DhnAE).

\* Added: the tail requires save acceptance before it starts (PRRT_kwDOSK-bwM7HhchW).

\* Covered: the MC module holds the mode constants (PRRT_kwDOSK-bwM7Df8lm).
\* Gap: the post-completion publish rule is unconfirmed (PRRT_kwDOSK-bwM7Df8lo).

\* Adjacency: PreviewObservationRestore.tla (branch #1918) owns the save half; StreamReadCancellation.tla
\* is the settlement reference; AtomicTextPublish.tla (PR 2965) owns the publish primitive.

\* Result: the base cfg passed clean (15 distinct states); each variant violated exactly its assigned invariant.
\* Cost: 3 TLC runs (1 base + 2 variants), each under a minute, one worker.

EXTENDS Integers

Mode == "Fixed"

Versions == {"v0", "v1", "v2"}

VARIABLES saveAccepted, saveResolved, settled, tailStarted, tailDone, published, tailDiagnosed
vars == <<saveAccepted, saveResolved, settled, tailStarted, tailDone, published, tailDiagnosed>>

Init ==
  /\ saveAccepted = FALSE /\ saveResolved = FALSE /\ settled = FALSE
  /\ tailStarted = FALSE /\ tailDone = FALSE
  /\ published = "v0" /\ tailDiagnosed = "v0"

\* The save is accepted: the edit is taken by the save path.
AcceptSave ==
  /\ ~saveAccepted
  /\ saveAccepted' = TRUE
  /\ UNCHANGED <<saveResolved, settled, tailStarted, tailDone, published, tailDiagnosed>>

\* The save resolves. Fixed resolves without waiting on the LSP settle; the TailBeforeSave
\* reading resolves only after the settle, so the result waits on diagnostics.
ResolveSave ==
  /\ saveAccepted /\ ~saveResolved
  /\ (Mode = "TailBeforeSave" => settled)
  /\ saveResolved' = TRUE
  /\ UNCHANGED <<saveAccepted, settled, tailStarted, tailDone, published, tailDiagnosed>>

\* The post-save diagnostics tail starts. All modes require the save to be accepted;
\* Fixed also waits for the resolve; TailBeforeSave may start before it.

StartTail ==
  /\ ~tailStarted
  /\ saveAccepted
  /\ (Mode # "TailBeforeSave" => saveResolved)
  /\ tailStarted' = TRUE
  /\ tailDiagnosed' = published
  /\ UNCHANGED <<saveAccepted, saveResolved, settled, tailDone, published>>

\* The tail completes (the LSP settle reported). Completion also marks the settle.
FinishTail ==
  /\ tailStarted /\ ~tailDone
  /\ tailDone' = TRUE
  /\ settled' = TRUE
  /\ UNCHANGED <<saveAccepted, saveResolved, tailStarted, published, tailDiagnosed>>

\* A newer publish supersedes the tail: the tail's diagnosed version tracks the latest
\* published version while the tail is live. TailNeverSuperseded drops the tracking.

Publish ==
  /\ published \in Versions
  /\ published' = IF published = "v0" THEN "v1" ELSE "v2"
  /\ tailDiagnosed' = IF (Mode = "TailNeverSuperseded" \/ ~tailStarted)
                      THEN tailDiagnosed ELSE published'
  /\ UNCHANGED <<saveAccepted, saveResolved, settled, tailStarted, tailDone>>

Next ==
  AcceptSave \/ ResolveSave \/ StartTail \/ FinishTail \/ Publish

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ saveAccepted \in BOOLEAN /\ saveResolved \in BOOLEAN /\ settled \in BOOLEAN
  /\ tailStarted \in BOOLEAN /\ tailDone \in BOOLEAN
  /\ published \in Versions
  /\ tailDiagnosed \in Versions

\* F1: the tail never completes while the save is unresolved.
SaveResolvesBeforeTail == ~tailDone \/ saveResolved

\* F2: the diagnosed version is the latest published version once the tail completes.
TailReportsCommittedVersion == ~tailDone \/ tailDiagnosed = published

====
