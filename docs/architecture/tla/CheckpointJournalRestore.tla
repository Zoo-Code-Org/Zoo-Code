---- MODULE CheckpointJournalRestore ----
\* Purpose: model restore of a worktree file from a checkpoint (ShadowCheckpointService).
\* Renamed from CheckpointRestore to avoid colliding with PR #2855.
\* Source at head: restoreCheckpoint (ShadowCheckpointService) runs git clean -f -d, git reset --hard and trims later checkpoints.

\* restoreFile(commitHash, filePath), isPathIgnored, and the missing-entry delete path are planned.
\* Planned-only guards not yet at head: live-edit check, containment check, and ignore check on delete.
\* Target rule: it keeps HEAD and checkpoint history. Sink: the worktree file replacement or delete.

\* Failures this change must prevent, one sentence each:

\*  F1  Restore proceeds on a path that the ignore check or a failed git lookup should block.
\*  F2  Restore overwrites a live edit whose replacement content is not ready.

\*  F3  Restore proceeds on a path that the containment check rejected before any Git call.
\*  F4  Delete of a missing entry proceeds on a path that the ignore check should block.
\* Invariants (opposite of F1-F4): VerdictsBeforeWrite, LiveEditPreserved, ContainedBeforeGit.

\* HeadKept is structural: no action in this model moves HEAD, so it is a null-result line.
\* EXPECTED before the run: base cfg passes clean; each variant fails exactly its named invariant.

\* Configs: CheckpointJournalRestore.cfg (Mode Fixed, must pass) plus one variant per mode:
\*   .IgnoreLookupFails, .DeleteIgnoresPath, .LiveEditOverwritten, .UncontainedPath.

\* Oracles: the Git ls-tree and check-ignore results, replacement content readiness, and
\*   shadow-index staging (staging happens only after the verdicts; not modeled).

\* Review ratchet (PR 2964, threads 4904856883, 4904856887, 4905718220): 1 covered (source header names restoreCheckpoint),
\* 0 added, 2 gap (Common is shared by EXTENDS; containment before each Git call is not modeled).

\* Adjacency: WriteToFileStreamState.tla and DiffViewTeardown.tla share the carrier pattern;

\*   CheckpointJournal.tla is the journal writer.
\* Result: EXPECTED held. Base cfg passes clean at 3024 distinct states; each variant fails

\*   exactly its named invariant. HeadKept holds in every mode (structural null result).
\* Cost: the 5-config gate ran in about 5 s wall (TLC 2.19, direct java, metadir outside the repo).

EXTENDS Common
Mode == "Fixed"

\* Verdict domains for the two Git probes.
IgnoreDomain == {"nomatch", "match", "error"}
LookupDomain == {"found", "missing", "error"}

VARIABLES ignoreVerdict, lookupVerdict, contained, liveEdit, replacementReady,
          liveEditAtWrite, containedAtWrite, writeVerdict, file, head, targetEntry, journal

vars == <<ignoreVerdict, lookupVerdict, contained, liveEdit, replacementReady,
         liveEditAtWrite, containedAtWrite, writeVerdict, file, head, targetEntry, journal>>

TypeOK ==
  /\ ignoreVerdict \in IgnoreDomain
  /\ lookupVerdict \in LookupDomain
  /\ contained \in BOOLEAN
  /\ liveEdit \in BOOLEAN
  /\ replacementReady \in BOOLEAN
  /\ liveEditAtWrite \in BOOLEAN
  /\ containedAtWrite \in BOOLEAN
  /\ writeVerdict \in {"none", "ok", "blocked"}
  /\ file \in {"orig", "restored", "deleted"}
  /\ head \in {"kept", "moved"}
  /\ targetEntry \in Eids \cup {"none"}
  /\ journal \in [Eids -> {Valid, Torn}]

Init ==
  /\ ignoreVerdict = "nomatch"
  /\ lookupVerdict = "found"
  /\ contained = TRUE
  /\ liveEdit = FALSE
  /\ replacementReady = FALSE
  /\ liveEditAtWrite = FALSE
  /\ containedAtWrite = FALSE
  /\ writeVerdict = "none"
  /\ file = "orig"
  /\ head = "kept"
  /\ targetEntry = "none"
  /\ journal = [e \in Eids |-> Valid]

\* The two Git probes are oracles: TLC tries every verdict result.
IgnoreProbe ==
  /\ \E v \in IgnoreDomain : ignoreVerdict' = v
  /\ UNCHANGED <<lookupVerdict, contained, liveEdit, replacementReady,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head,
                targetEntry, journal>>

LookupProbe ==
  /\ \E v \in LookupDomain : lookupVerdict' = v
  /\ UNCHANGED <<ignoreVerdict, contained, liveEdit, replacementReady,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head,
                targetEntry, journal>>

ContainProbe ==
  /\ \E c \in BOOLEAN : contained' = c
  /\ UNCHANGED <<ignoreVerdict, lookupVerdict, liveEdit, replacementReady,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head,
                targetEntry, journal>>

\* A live edit arrives and the replacement content becomes ready (sink-side events).
EditArrives ==
  /\ liveEdit' = TRUE
  /\ UNCHANGED <<ignoreVerdict, lookupVerdict, contained, replacementReady,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head,
                targetEntry, journal>>

ContentReady ==
  /\ replacementReady' = TRUE
  /\ UNCHANGED <<ignoreVerdict, lookupVerdict, contained, liveEdit,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head,
                targetEntry, journal>>

\* The restore target is a journal entry id; the shared operator reads it.
ChooseTarget ==
  /\ \E e \in Eids \cup {"none"} : targetEntry' = e
  /\ UNCHANGED <<ignoreVerdict, lookupVerdict, contained, liveEdit, replacementReady,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head, journal>>

SetJournal ==
  /\ \E j \in [Eids -> {Valid, Torn}] : journal' = j
  /\ UNCHANGED <<ignoreVerdict, lookupVerdict, contained, liveEdit, replacementReady,
                liveEditAtWrite, containedAtWrite, writeVerdict, file, head, targetEntry>>

\* Restore writes or deletes the file. Fixed mode requires definite verdicts and checks
\*   ignore on both found (restore) and missing (delete) paths.

Restore ==
  /\ file = "orig"
  /\ targetEntry # "none"
  /\ EntryShaped(ReadEntry(journal, targetEntry))
  /\ \/ (Mode = "Fixed"
       /\ contained
       /\ ignoreVerdict = "nomatch"
       /\ lookupVerdict = "found"
       /\ (~liveEdit \/ replacementReady)
       /\ file' = "restored"
       /\ writeVerdict' = "ok"
       /\ liveEditAtWrite' = liveEdit
       /\ containedAtWrite' = contained)
   \/ (Mode = "Fixed"
       /\ contained
       /\ ignoreVerdict = "nomatch"
       /\ lookupVerdict = "missing"
       /\ (~liveEdit \/ replacementReady)
       /\ file' = "deleted"
       /\ writeVerdict' = "ok"
       /\ liveEditAtWrite' = liveEdit
       /\ containedAtWrite' = contained)
   \/ (Mode = "IgnoreLookupFails"
       /\ contained
       /\ (~liveEdit \/ replacementReady)
       /\ file' = (IF lookupVerdict = "missing" THEN "deleted" ELSE "restored")
       /\ writeVerdict' =
            (IF ignoreVerdict # "nomatch" \/ lookupVerdict = "error"
             THEN "blocked" ELSE "ok")
       /\ liveEditAtWrite' = liveEdit
       /\ containedAtWrite' = contained)
   \/ (Mode = "DeleteIgnoresPath"
       /\ contained
       /\ lookupVerdict = "missing"
       /\ (~liveEdit \/ replacementReady)
       /\ file' = "deleted"
       /\ writeVerdict' = (IF ignoreVerdict # "nomatch" THEN "blocked" ELSE "ok")
       /\ liveEditAtWrite' = liveEdit
       /\ containedAtWrite' = contained)
   \/ (Mode = "LiveEditOverwritten"
       /\ contained
       /\ ignoreVerdict = "nomatch"
       /\ lookupVerdict \in {"found", "missing"}
       /\ file' = (IF lookupVerdict = "missing" THEN "deleted" ELSE "restored")
       /\ writeVerdict' = "ok"
       /\ liveEditAtWrite' = liveEdit
       /\ containedAtWrite' = contained)
   \/ (Mode = "UncontainedPath"
       /\ ignoreVerdict = "nomatch"
       /\ lookupVerdict \in {"found", "missing"}
       /\ (~liveEdit \/ replacementReady)
       /\ file' = (IF lookupVerdict = "missing" THEN "deleted" ELSE "restored")
       /\ writeVerdict' = "ok"
       /\ liveEditAtWrite' = liveEdit
       /\ containedAtWrite' = contained)
  /\ UNCHANGED <<ignoreVerdict, lookupVerdict, contained, liveEdit, replacementReady,
                head, targetEntry, journal>>

Next ==
  IgnoreProbe \/ LookupProbe \/ ContainProbe \/ EditArrives \/ ContentReady
  \/ ChooseTarget \/ SetJournal \/ Restore

Spec == Init /\ [][Next]_vars

VerdictsBeforeWrite == file \in {"restored", "deleted"} => writeVerdict = "ok"

LiveEditPreserved == file \in {"restored", "deleted"} => ~liveEditAtWrite \/ replacementReady

ContainedBeforeGit == file \in {"restored", "deleted"} => containedAtWrite

HeadKept == head = "kept"

====
