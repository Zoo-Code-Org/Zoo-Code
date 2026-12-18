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
\* Ratchet: 0 covered, 0 added, 0 gap; no review round has run on these spec files yet.

\* Adjacency: PreviewObservationRestore.tla (branch #1918) owns the save half; StreamReadCancellation.tla
\* is the settlement reference; AtomicTextPublish.tla (PR 2965) owns the publish primitive.

\* Result: the base cfg passed clean (12 distinct states); each variant violated exactly its assigned invariant.
\* Cost: 3 TLC runs (1 base + 2 variants), each under a minute, one worker.

EXTENDS Integers

Mode == "Fixed"

Versions == {"v0", "v1", "v2"}

VARIABLES saveResolved, tailStarted, tailDone, published, tailDiagnosed
vars == <<saveResolved, tailStarted, tailDone, published, tailDiagnosed>>

Init ==
  /\ saveResolved = FALSE /\ tailStarted = FALSE /\ tailDone = FALSE
  /\ published = "v0" /\ tailDiagnosed = "v0"

\* The save resolves immediately (the #1403 shape), in every mode; the ordering is modeled on
\* the tail side.

Save ==
  /\ ~saveResolved
  /\ saveResolved' = TRUE
  /\ UNCHANGED <<tailStarted, tailDone, published, tailDiagnosed>>

\* The post-save diagnostics tail starts. Fixed starts only after the save resolves; the
\* TailBeforeSave reading starts the tail on the pre-save version instead.

StartTail ==
  /\ ~tailStarted
  /\ (Mode # "TailBeforeSave" => saveResolved)
  /\ tailStarted' = TRUE
  /\ tailDiagnosed' = published
  /\ UNCHANGED <<saveResolved, tailDone, published>>

\* The tail completes (the LSP settle reported).
FinishTail ==
  /\ tailStarted /\ ~tailDone
  /\ tailDone' = TRUE
  /\ UNCHANGED <<saveResolved, tailStarted, published, tailDiagnosed>>

\* A newer publish supersedes the tail: the tail's diagnosed version tracks the latest
\* published version while the tail is live. TailNeverSuperseded drops the tracking.

Publish ==
  /\ published \in Versions
  /\ published' = IF published = "v0" THEN "v1" ELSE "v2"
  /\ tailDiagnosed' = IF (Mode = "TailNeverSuperseded" \/ ~tailStarted)
                      THEN tailDiagnosed ELSE published'
  /\ UNCHANGED <<saveResolved, tailStarted, tailDone>>

Next ==
  Save \/ StartTail \/ FinishTail \/ Publish

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ saveResolved \in BOOLEAN /\ tailStarted \in BOOLEAN /\ tailDone \in BOOLEAN
  /\ published \in Versions
  /\ tailDiagnosed \in Versions

\* F1: the tail never completes while the save is unresolved.
SaveResolvesBeforeTail == ~tailDone \/ saveResolved

\* F2: the diagnosed version is the latest published version once the tail completes.
TailReportsCommittedVersion == ~tailDone \/ tailDiagnosed = published

====
