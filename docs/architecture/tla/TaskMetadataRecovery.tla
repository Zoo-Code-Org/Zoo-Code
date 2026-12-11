---- MODULE TaskMetadataRecovery ----
(*
Source: FileContextTracker.readTaskMetadata reads the task metadata file.
Sink: FileContextTracker.saveTaskMetadata commits the in-memory snapshot, and
FileContextTracker.recordInMemoryTracking keeps the edit-origin marker that
FileContextTracker.setupFileWatcher's onDidChange consults.
Failure: a read of an absent canonical file selects the empty default while a
committed backup holds the entries, and the next save drops those entries.
A second failure: a tracking call leaves no edit-origin marker when a watcher
event for Roo's own write arrives, so the event is reported as a user edit.
Invariant: CommittedEntriesSurvive keeps every committed entry in the canonical
file or in a backup. NoWriteAfterUnavailableRead keeps a save off a read that
could not complete. NoFalseUserEdit keeps Roo's own write out of the user-edit
report.
Expect: the base config passes. PreFix (read selects the empty default)
violates CommittedEntriesSurvive. NoFailedReadGuard (save after a failed read)
violates NoWriteAfterUnavailableRead. DroppedEditOrigin (no marker on the
failed-read path) and LateEditOrigin (the marker waits for the read to finish)
violate NoFalseUserEdit.
Scope: the crash that moves the committed file to a backup, the marker update,
the read, the next save, and one watcher event. The watcher event can land
before the read, during the read, or after the read, and the tracking call
continues after it. The backup's readability is a state, so the base config
reaches both the restore path and the failed-read path. Parsing and locks are
oracles.
Results: base passes 36 states. PreFix fails CommittedEntriesSurvive at 24
states. NoFailedReadGuard fails NoWriteAfterUnavailableRead at 24 states.
DroppedEditOrigin and LateEditOrigin each fail NoFalseUserEdit at 10 states.
Both edit-origin counterexamples are Read then Watch with no marker: the watcher
event lands while the read is in flight. The base state count rises because the
watcher event no longer ends the call: the read, the save and the restore stay
reachable before and after it.
The PreFix counterexample is the defect: the read reports success with no
entries while the backup holds them, and the save commits the new entry alone.
The edit-origin counterexamples are the review findings: the marker is absent
when the watcher event arrives, so the report names Roo's own write.
Replay: FileContextTracker.recovery.spec.ts fails on the unfixed reader and
passes with the recovery read. The tied-backup test is the control for a
restore that refuses. The EIO/EACCES test fails on a reader that classifies the
error as missing. The watcher tests fail on a tracker that marks after the read
and on one that returns before the marker update.
Cost: one agent, about forty minutes. Each TLC run takes under one second.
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
Ratchet (PR #2907 review round 3, head 59825a97): 0 covered, 1 added, 0 gap.
  added: thread 4843712799 (model the watcher event during the metadata read) -
    the Mark action, the widened Watch guard, and the LateEditOrigin config.
Ratchet (PR #2907 review round 4, head 8c17821e): 0 covered, 1 added, 1 gap.
  added: thread 4844107154 (keep tracking alive after the watcher event) - the
    delivered state, Watch leaves phase alone, so the read and the save stay
    reachable after an early event.
  gap: thread 4844107176 (match both console.error arguments in the test) -
    assertion arity is test mechanics, and the model has no assertion state.
Gate: TaskMetadataRecovery.cfg pass, PreFix.cfg fail (CommittedEntriesSurvive),
NoFailedReadGuard.cfg fail (NoWriteAfterUnavailableRead),
DroppedEditOrigin.cfg fail (NoFalseUserEdit),
LateEditOrigin.cfg fail (NoFalseUserEdit).
*)

EXTENDS Naturals, FiniteSets

CONSTANTS ReaderRecovers, GuardFailedRead, KeepEditOrigin, MarkBeforeRead

Committed == {1, 2}
NewEntry == 3
Entries == Committed \cup {NewEntry}
ReadStates == {"none", "ok", "failed"}
Phases == {"start", "marked", "read", "tracked"}

VARIABLES canonPresent, canon, bak, bakReadable, readState, snap, writes,
          phase, marker, falseUserEdit, delivered

vars == <<canonPresent, canon, bak, bakReadable, readState, snap, writes,
          phase, marker, falseUserEdit, delivered>>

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
    /\ delivered \in BOOLEAN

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
    /\ delivered = FALSE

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
                   falseUserEdit, delivered>>

\* The tracking call records the edit-origin marker before it awaits the read.
Mark ==
    /\ phase = "start"
    /\ MarkBeforeRead
    /\ phase' = "marked"
    /\ marker' = TRUE
    /\ UNCHANGED <<canonPresent, canon, bak, bakReadable, readState, snap,
                   writes, falseUserEdit, delivered>>

\* The reader selects its result. The shared protocol restores a committed
\* backup only when the reader uses it, and cannot restore an unreadable one.
\* A reader that marks before its read runs Mark first; a late reader starts
\* the read with no marker.
Read ==
    /\ readState = "none"
    /\ phase \in {"start", "marked"}
    /\ (phase = "marked" \/ ~MarkBeforeRead)
    /\ UNCHANGED <<writes, bakReadable, marker, falseUserEdit, delivered>>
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

\* The marker update where a late reader places it: after the read, and only
\* for a read that completed unless KeepEditOrigin holds. The code that marks
\* before its read leaves the marker as Mark set it.
Track ==
    /\ phase = "read"
    /\ phase' = "tracked"
    /\ marker' = IF MarkBeforeRead
        THEN marker
        ELSE IF readState = "failed"
            THEN IF KeepEditOrigin THEN TRUE ELSE FALSE
            ELSE TRUE
    /\ UNCHANGED <<canonPresent, canon, bak, bakReadable, readState, snap,
                   writes, falseUserEdit, delivered>>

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
    /\ UNCHANGED <<bakReadable, readState, snap, phase, marker, falseUserEdit,
                   delivered>>

\* One watcher event for Roo's own write arrives while the tracking call runs or
\* after it returns. The event only consumes the marker: the call keeps its
\* phase and still reads and saves. delivered stops a second event, which is
\* outside this scope.
Watch ==
    /\ ~delivered
    /\ phase \in {"marked", "read", "tracked"}
    /\ delivered' = TRUE
    /\ marker' = FALSE
    /\ falseUserEdit' = IF marker THEN FALSE ELSE TRUE
    /\ UNCHANGED <<canonPresent, canon, bak, bakReadable, readState, snap,
                   writes, phase>>

Next == Crash \/ Mark \/ Read \/ Track \/ Write \/ Watch

Spec == Init /\ [][Next]_vars

CommittedEntriesSurvive == Committed \subseteq canon \cup bak

NoWriteAfterUnavailableRead == writes = 1 => readState /= "failed"

NoFalseUserEdit == falseUserEdit = FALSE

====
