---- MODULE TaskMetadataRecovery ----
(*
Source: FileContextTracker.readTaskMetadata reads the task metadata file.
Sink: FileContextTracker.saveTaskMetadata commits the in-memory snapshot.
Failure: a read of an absent canonical file selects the empty default while a
committed backup holds the entries, and the next save drops those entries.
Invariant: CommittedEntriesSurvive keeps every committed entry in the canonical
file or in a backup. NoWriteAfterUnavailableRead keeps a save off a read that
could not complete.
Expect: the base config passes. PreFix (read selects the empty default)
violates CommittedEntriesSurvive. NoFailedReadGuard (save after a failed read)
violates NoWriteAfterUnavailableRead.
Scope: the crash that moves the committed file to a backup, the read, and the
next save. The backup's readability is a state, so the base config reaches both
the restore path and the failed-read path. Parsing and locks are oracles.
Results: base passes 10 states. PreFix fails CommittedEntriesSurvive at 11
states. NoFailedReadGuard fails NoWriteAfterUnavailableRead at 11 states.
The PreFix counterexample is the defect: the read reports success with no
entries while the backup holds them, and the save commits the new entry alone.
Replay: FileContextTracker.recovery.spec.ts fails on the unfixed reader and
passes with the recovery read. The tied-backup test is the control for a
restore that refuses.
Cost: one agent, about fifteen minutes. Each TLC run takes under one second.
Ratchet: 0 covered, 0 added, 0 gap (first version). PR reviews add here.
*)

EXTENDS Naturals, FiniteSets

CONSTANTS ReaderRecovers, GuardFailedRead

Committed == {1, 2}
NewEntry == 3
Entries == Committed \cup {NewEntry}
ReadStates == {"none", "ok", "failed"}

VARIABLES canonPresent, canon, bak, bakReadable, readState, snap, writes

vars == <<canonPresent, canon, bak, bakReadable, readState, snap, writes>>

TypeOK ==
    /\ canonPresent \in BOOLEAN
    /\ canon \in SUBSET Entries
    /\ bak \in SUBSET Entries
    /\ bakReadable \in BOOLEAN
    /\ readState \in ReadStates
    /\ snap \in SUBSET Entries
    /\ writes \in 0..1

Init ==
    /\ canonPresent = TRUE
    /\ canon = Committed
    /\ bak = {}
    /\ bakReadable \in BOOLEAN
    /\ readState = "none"
    /\ snap = {}
    /\ writes = 0

\* An interrupted two-step replacement moves the committed file to a backup.
Crash ==
    /\ canonPresent = TRUE
    /\ bak = {}
    /\ readState = "none"
    /\ writes = 0
    /\ canonPresent' = FALSE
    /\ canon' = {}
    /\ bak' = canon
    /\ UNCHANGED <<bakReadable, readState, snap, writes>>

\* The reader selects its result. The shared protocol restores a committed
\* backup only when the reader uses it, and cannot restore an unreadable one.
Read ==
    /\ readState = "none"
    /\ writes = 0
    /\ UNCHANGED <<writes, bakReadable>>
    /\ IF canonPresent = FALSE /\ bak /= {}
        THEN IF ReaderRecovers /\ bakReadable = FALSE
            THEN /\ readState' = "failed"
                 /\ snap' = {}
                 /\ UNCHANGED <<canonPresent, canon, bak>>
            ELSE IF ReaderRecovers
                THEN /\ readState' = "ok"
                     /\ snap' = bak
                     /\ canonPresent' = TRUE
                     /\ canon' = bak
                     /\ UNCHANGED bak
                ELSE /\ readState' = "ok"
                     /\ snap' = {}
                     /\ UNCHANGED <<canonPresent, canon, bak>>
        ELSE /\ readState' = "ok"
             /\ snap' = IF canonPresent THEN canon ELSE {}
             /\ UNCHANGED <<canonPresent, canon, bak>>

\* The next save commits the in-memory snapshot plus the new entry. A backup
\* cannot outlive a successful commit of the snapshot.
Write ==
    /\ readState /= "none"
    /\ writes = 0
    /\ (GuardFailedRead => readState /= "failed")
    /\ canonPresent' = TRUE
    /\ canon' = snap \cup {NewEntry}
    /\ bak' = {}
    /\ writes' = 1
    /\ UNCHANGED <<bakReadable, readState, snap>>

Next == Crash \/ Read \/ Write

Spec == Init /\ [][Next]_vars

CommittedEntriesSurvive == Committed \subseteq canon \cup bak

NoWriteAfterUnavailableRead == writes = 1 => readState /= "failed"

====
