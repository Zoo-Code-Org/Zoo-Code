---- MODULE RollbackResolve ----
\* Purpose: model rollback target resolution and apply (rollback.ts).
\* Source: rollbackStep, rollbackFile, restoreLatestFile. Sink: the worktree restore (the

\*   restoreFile call) and the RollbackStepOutcome record.
\* Planned design-target guards not yet in #2709 rollback.ts: run-once, fresh-snapshot,
\*   and newer-edit checks.
\* Intended contract: reject empty stepId; #2709 uses if (stepCheckpointId) so "" and
\*   undefined both restore the latest entry.
\* Moved baseline: ReopenRepo advances baseHash to moved; MovedBaseline uses baseHash.
\* Failures this change must prevent, one sentence each:

\*  F1  An empty stepCheckpointId takes the forward-restore branch instead of rejection.
\*  F2  A reopened task falls back to a moved service baseline instead of the task-start commit.

\*  F3  A restore runs on a stale snapshot after a concurrent journal publish during the wait.
\*  F4  A restore overwrites a newer live version that should be preserved.

\*  F5  A step resolves a torn journal entry.
\*  F6  A double press runs the same step twice.

\* Invariants (opposite of F1-F6): EmptyIdNoRestore, FallbackNeverMoved, FreshSnapshotAtRestore,
\*   NewerNotClobbered, EntryValidOnResolve, StepRunsOnce.

\* EXPECTED before the run: base cfg passes clean; each variant fails exactly its named invariant.
\* Configs: RollbackResolve.cfg (Mode Fixed, must pass) plus one variant per mode:

\*   .EmptyStepId, .MovedBaseline, .SnapshotCheck, .RestoreOverNewer, .RestoreTornStep,
\*   .DoublePressRuns.

\* Oracles: the fs restore result and cross-host journal writes (one host here).

\* Review ratchet (PR 2964, threads 4904856889, 4904856893): 1 covered (each variant config names one invariant),
\* 1 gap (the check and the restore stay one action).

\* Adjacency: CheckpointJournal.tla owns the journal; CheckpointJournalRestore.tla owns the verdicts.
\* Result: EXPECTED held. Base cfg passes clean at 160 distinct states; each variant fails

\*   exactly its named invariant.
\* Cost: the 7-config gate ran in about 5 s wall (TLC 2.19, direct java, metadir outside the repo).

EXTENDS Common, Integers
Mode == "Fixed"

StepIds == {"", "c1", "c2", "undef"}
TargetDomain == {"none", "entry", "taskStart", "moved", "forward"}
VersionDomain == {"none", "base", "newer"}

VARIABLES stepId, journal, baseHash, target, restored, restores, writeVersion, liveVersion,
          snapObs, snapCur

vars == <<stepId, journal, baseHash, target, restored, restores, writeVersion, liveVersion,
         snapObs, snapCur>>

TypeOK ==
  /\ stepId \in StepIds
  /\ journal \in [Eids -> {Valid, Torn}]
  /\ baseHash \in {"taskStart", "moved"}
  /\ target \in TargetDomain
  /\ restored \in BOOLEAN
  /\ restores \in 0..2
  /\ writeVersion \in VersionDomain
  /\ liveVersion \in VersionDomain
  /\ snapObs \in {"s0", "s1"}
  /\ snapCur \in {"s0", "s1"}

Init ==
  /\ stepId = "c1"
  /\ journal = [e \in Eids |-> Valid]
  /\ baseHash = "taskStart"
  /\ target = "none"
  /\ restored = FALSE
  /\ restores = 0
  /\ writeVersion = "none"
  /\ liveVersion = "base"
  /\ snapObs = "s0"
  /\ snapCur = "s0"

\* Input domain for the step id, including the empty and undefined cases. The id is
\* frozen once a restore has run.

SetStepId ==
  /\ ~restored
  /\ \E s \in StepIds : stepId' = s
  /\ UNCHANGED <<journal, baseHash, target, restored, restores, writeVersion, liveVersion,
                snapObs, snapCur>>

\* The journal can hold a torn entry (the step-resolution read reads the entry the step wrote).
\* It is set before resolution; resolution reads a fixed journal.

SetJournal ==
  /\ ~restored
  /\ \E j \in [Eids -> {Valid, Torn}] : journal' = j
  /\ UNCHANGED <<stepId, baseHash, target, restored, restores, writeVersion, liveVersion,
                snapObs, snapCur>>

\* ReopenRepo: reopening the shadow repo can advance service.baseHash past task start.
ReopenRepo ==
  /\ ~restored
  /\ baseHash = "taskStart"
  /\ baseHash' = "moved"
  /\ UNCHANGED <<stepId, journal, target, restored, restores, writeVersion,
                liveVersion, snapObs, snapCur>>

\* A newer live edit arrives while the restore is planned.
NewerEdit ==
  /\ liveVersion' = "newer"
  /\ UNCHANGED <<stepId, journal, baseHash, target, restored, restores, writeVersion, snapObs,
                snapCur>>

\* A concurrent append publishes C2 during the wait (the concurrent-append reviewer model).
\* The publish happens before the restore finishes.

Publish ==
  /\ ~restored
  /\ snapCur = "s0"
  /\ snapCur' = "s1"
  /\ UNCHANGED <<stepId, journal, baseHash, target, restored, restores, writeVersion,
                liveVersion, snapObs>>

\* ResolveStep resolves the target and applies it in one step. Fixed mode enforces the
\*   intended contract (reject "") and pins first-step rollback to taskStart.

ResolveStep ==
  /\ \/ (Mode = "Fixed"
       /\ stepId \in {"c1", "c2"}
       /\ ReadEntry(journal, stepId) = Valid
       /\ ~restored
       /\ restores < 1
       /\ snapObs = snapCur
       /\ liveVersion # "newer"
       /\ target' = "entry"
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "Fixed"
       /\ stepId = "undef"
       /\ ~restored
       /\ restores < 1
       /\ snapObs = snapCur
       /\ liveVersion # "newer"
       /\ target' = "taskStart"
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "EmptyStepId"
       /\ stepId = ""
       /\ ~restored
       /\ restores < 1
       /\ snapObs = snapCur
       /\ liveVersion # "newer"
       /\ target' = "forward"
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "MovedBaseline"
       /\ stepId = "undef"
       /\ ~restored
       /\ restores < 1
       /\ snapObs = snapCur
       /\ liveVersion # "newer"
       /\ target' = baseHash
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "SnapshotCheck"
       /\ stepId \in {"c1", "c2"}
       /\ ReadEntry(journal, stepId) = Valid
       /\ ~restored
       /\ restores < 1
       /\ liveVersion # "newer"
       /\ target' = "entry"
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "RestoreOverNewer"
       /\ stepId \in {"c1", "c2"}
       /\ ReadEntry(journal, stepId) = Valid
       /\ ~restored
       /\ restores < 1
       /\ snapObs = snapCur
       /\ target' = "entry"
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "RestoreTornStep"
       /\ stepId \in {"c1", "c2"}
       /\ ~restored
       /\ restores < 1
       /\ snapObs = snapCur
       /\ liveVersion # "newer"
       /\ target' = "entry"
       /\ restored' = TRUE
       /\ restores' = 1
       /\ writeVersion' = liveVersion)
   \/ (Mode = "DoublePressRuns"
       /\ stepId \in {"c1", "c2"}
       /\ ReadEntry(journal, stepId) = Valid
       /\ restores < 2
       /\ snapObs = snapCur
       /\ liveVersion # "newer"
       /\ target' = "entry"
       /\ restored' = TRUE
       /\ restores' = restores + 1
       /\ writeVersion' = liveVersion)
  /\ UNCHANGED <<stepId, journal, baseHash, liveVersion, snapObs, snapCur>>

Next == SetStepId \/ SetJournal \/ ReopenRepo \/ NewerEdit \/ Publish \/ ResolveStep

Spec == Init /\ [][Next]_vars

EmptyIdNoRestore == restores > 0 => stepId # ""

FallbackNeverMoved == target # "moved"

FreshSnapshotAtRestore == restored => snapObs = snapCur

NewerNotClobbered == writeVersion # "newer"

EntryValidOnResolve == target = "entry" => ReadEntry(journal, stepId) = Valid

StepRunsOnce == restores <= 1

====
