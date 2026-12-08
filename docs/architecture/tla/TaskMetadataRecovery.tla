---- MODULE TaskMetadataRecovery ----
(*
Source: FileContextTracker.readTaskMetadata reads the task metadata file.
Sink: FileContextTracker.saveTaskMetadata commits the in-memory snapshot, and
FileContextTracker.recordInMemoryTracking keeps the edit-origin marker that
FileContextTracker.setupFileWatcher's onDidChange consults.
Failure: a read of an absent canonical file selects the empty default while a
committed backup holds the entries, and the next save drops those entries.
A second failure: a tracking call that returns after a read that could not
complete leaves no edit-origin marker, so the next watcher event for Roo's own
write is reported as a user edit.
Invariant: CommittedEntriesSurvive keeps every committed entry in the canonical
file or in a backup. NoWriteAfterUnavailableRead keeps a save off a read that
could not complete. NoFalseUserEdit keeps Roo's own write out of the user-edit
report.
Expect: the base config passes. PreFix (read selects the empty default)
violates CommittedEntriesSurvive. NoFailedReadGuard (save after a failed read)
violates NoWriteAfterUnavailableRead. DroppedEditOrigin (the early return skips
the marker) violates NoFalseUserEdit.
Scope: the crash that moves the committed file to a backup, the read, the
in-memory bookkeeping, the next save, and one later watcher event. The backup's
readability is a state, so the base config reaches both the restore path and the
failed-read path. Parsing and locks are oracles.
Results: base passes 22 states. PreFix fails CommittedEntriesSurvive at 14
states. NoFailedReadGuard fails NoWriteAfterUnavailableRead at 14 states.
DroppedEditOrigin fails NoFalseUserEdit at 19 states.
The PreFix counterexample is the defect: the read reports success with no
entries while the backup holds them, and the save commits the new entry alone.
The DroppedEditOrigin counterexample is the review finding: the read fails, the
call returns without the marker, and the watcher reports Roo's write as a user
edit.
Replay: FileContextTracker.recovery.spec.ts fails on the unfixed reader and
passes with the recovery read. The tied-backup test is the control for a
restore that refuses. The EIO/EACCES test fails on a reader that classifies the
error as missing; the watcher test fails on a tracker that returns before the
marker update.
Cost: one agent, about twenty minutes. Each TLC run takes under one second.
Ratchet (PR #2907 review round 1, head 1bc3c8eb): 1 covered, 1 added, 0 gap.
  covered: thread 4840936989 (add an EIO/EACCES read-failure test) - the base
    config already reaches the failed read (Read with bakReadable = FALSE) and
    checks CommittedEntriesSurvive plus NoWriteAfterUnavailableRead.
  added: thread 4840936999 (keep the edit-origin marker when the read fails) -
    NoFalseUserEdit, and the DroppedEditOrigin config.
  gap: none - both findings reduce to states this model already holds.
Ratchet (PR #2907 review round 2, head dc981d5d): 0 covered, 0 added, 1 gap.
  gap: threads 4843249293 and its re-flag 4843462213 (await the
    watcher-triggered tracking call before cleanup) - this concerns test-harness
    scheduling, not tracker state. The model has no async scheduler, so no
    invariant can express it.
Gate: TaskMetadataRecovery.cfg pass, PreFix.cfg fail (CommittedEntriesSurvive),
NoFailedReadGuard.cfg fail (NoWriteAfterUnavailableRead),
DroppedEditOrigin.cfg fail (NoFalseUserEdit).
*)

EXTENDS Naturals, FiniteSets

CONSTANTS ReaderRecovers, GuardFailedRead, KeepEditOrigin

Committed == {1, 2}
NewEntry == 3
Entries == Committed \cup {NewEntry}
ReadStates == {"none", "ok", "failed"}
Phases == {"start", "read", "tracked", "watched"}

VARIABLES canonPresent, canon, bak, bakReadable, readState, snap, writes,
          phase, marker, falseUserEdit

vars == <<canonPresent, canon, bak, bakReadable, readState, snap, writes,
          phase, marker, falseUserEdit>>

TypeOK ==
    /\ canonPresent \in BOOLEAN
    /\ canon \in SUBSET Entries
    /\ bak \in SUBSET Entries
    /\ bakReadable \in BOOLEAN
    /\ readState \in ReadStates
    /\ snap \in SUBSET Entries
    /\ writes \in 0..1
    /\ phase \in Phases
    /\ marker \in BOOLEAN
    /\ falseUserEdit \in BOOLEAN

Init ==
    /\ canonPresent = TRUE
    /\ canon = Committed
    /\ bak = {}
    /\ bakReadable \in BOOLEAN
    /\ readState = "none"
    /\ snap = {}
    /\ writes = 0
    /\ phase = "start"
    /\ marker = FALSE
    /\ falseUserEdit = FALSE

\* An interrupted two-step replacement moves the committed file to a backup.
Crash ==
    /\ canonPresent = TRUE
    /\ bak = {}
    /\ readState = "none"
    /\ writes = 0
    /\ phase = "start"
    /\ canonPresent' = FALSE
    /\ canon' = {}
    /\ bak' = canon
    /\ UNCHANGED <<bakReadable, readState, snap, writes, phase, marker,
                   falseUserEdit>>

\* The reader selects its result. The shared protocol restores a committed
\* backup only when the reader uses it, and cannot restore an unreadable one.
Read ==
    /\ readState = "none"
    /\ phase = "start"
    /\ UNCHANGED <<writes, bakReadable, marker, falseUserEdit>>
    /\ IF canonPresent = FALSE /\ bak /= {}
        THEN IF ReaderRecovers /\ bakReadable = FALSE
            THEN /\ readState' = "failed"
                 /\ snap' = {}
                 /\ phase' = "read"
                 /\ UNCHANGED <<canonPresent, canon, bak>>
            ELSE IF ReaderRecovers
                THEN /\ readState' = "ok"
                     /\ snap' = bak
                     /\ canonPresent' = TRUE
                     /\ canon' = bak
                     /\ phase' = "read"
                     /\ UNCHANGED bak
                ELSE /\ readState' = "ok"
                     /\ snap' = {}
                     /\ phase' = "read"
                     /\ UNCHANGED <<canonPresent, canon, bak>>
        ELSE /\ readState' = "ok"
             /\ snap' = IF canonPresent THEN canon ELSE {}
             /\ phase' = "read"
             /\ UNCHANGED <<canonPresent, canon, bak>>

\* The tracking call records its in-memory effect. The edit-origin marker is
\* in-memory bookkeeping, so its value must not depend on the read result.
Track ==
    /\ phase = "read"
    /\ marker = FALSE
    /\ phase' = "tracked"
    /\ IF readState = "failed"
        THEN marker' = IF KeepEditOrigin THEN TRUE ELSE FALSE
        ELSE marker' = TRUE
    /\ UNCHANGED <<canonPresent, canon, bak, bakReadable, readState, snap,
                   writes, falseUserEdit>>

\* The next save commits the in-memory snapshot plus the new entry. A backup
\* cannot outlive a successful commit of the snapshot.
Write ==
    /\ readState /= "none"
    /\ phase \in {"read", "tracked"}
    /\ writes = 0
    /\ (GuardFailedRead => readState /= "failed")
    /\ canonPresent' = TRUE
    /\ canon' = snap \cup {NewEntry}
    /\ bak' = {}
    /\ writes' = 1
    /\ UNCHANGED <<bakReadable, readState, snap, phase, marker, falseUserEdit>>

\* A watcher event for Roo's own write arrives after the call returned. The
\* marker decides whether the change is consumed or reported as a user edit.
Watch ==
    /\ phase = "tracked"
    /\ IF marker
        THEN /\ marker' = FALSE
             /\ UNCHANGED falseUserEdit
        ELSE /\ marker' = FALSE
             /\ falseUserEdit' = TRUE
    /\ phase' = "watched"
    /\ UNCHANGED <<canonPresent, canon, bak, bakReadable, readState, snap,
                   writes>>

Next == Crash \/ Read \/ Track \/ Write \/ Watch

Spec == Init /\ [][Next]_vars

CommittedEntriesSurvive == Committed \subseteq canon \cup bak

NoWriteAfterUnavailableRead == writes = 1 => readState /= "failed"

NoFalseUserEdit == falseUserEdit = FALSE

====
