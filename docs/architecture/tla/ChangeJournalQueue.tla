---- MODULE ChangeJournalQueue ----
\* Models withTaskLock, appendChanges, syncDirectory, and createdAncestors in src/core/checkpoints/changeJournal.ts.
\* Source: concurrent appendChanges calls for one task key. Sink: atomic rename, syncDirectory, and queue cleanup.
\* Rule: updates for one key run one at a time, and created ancestor dirs stay pending until synced.
\* Rule: pre-rename failures leave the journal unchanged; post-rename sync failures keep the renamed journal visible.
\* Failure 1: overlapping runs overwrite each other's read-modify-write snapshot.
\* Failure 2: a rejected predecessor leaves later waiters permanently blocked.
\* Failure 3: a retry skips ancestor syncs after a prior attempt created the directory and failed before sync.
\* Failure 4: a pre-rename failure mutates the visible journal.
\* Invariant NoConcurrentRuns: at most one run for the task key executes at a time.
\* Invariant NoLostUpdate: every renamed entry stays present in the journal.
\* Invariant NoStrandedWaiter: every waiting call has a live or waiting predecessor.
\* Invariant ResolvedHasSyncedAncestors: no call resolves while a created ancestor sync is still missing.
\* Invariant PreRenameFailureUnchanged: the journal contains only entries that completed rename.
\* Modes: AsWritten (fixed), BlindDelete, ThenOnly, DropPendingSync, CorruptPreRename.
\* Expected before run: AsWritten holds; each sabotage mode violates its target invariant.
\* Result: AsWritten (ChangeJournalQueue.cfg) passes (569 generated, 494 distinct, exit 0).
\* Result: BlindDelete violates NoConcurrentRuns (30 generated, 27 distinct, exit 12).
\* Result: ThenOnly violates NoStrandedWaiter (16 generated, 14 distinct, exit 12).
\* Result: DropPendingSync violates ResolvedHasSyncedAncestors (63 generated, 50 distinct, exit 12).
\* Result: CorruptPreRename violates PreRenameFailureUnchanged (6 generated, 6 distinct, exit 12).
\* Review ratchet (PR 2707): covered 1 (PRRT_kwDOSK-bwM68J7TF), added 1 (PRRT_kwDOSK-bwM68MQJh),
\* gap 2 (PRRT_kwDOSK-bwM68J7TP blank-tail parsing and PRRT_kwDOSK-bwM68LQIw diffStats typing; parser is an oracle).
\* Cost: each config completes in under 1 second with MaxCalls = 3.
\* Reproduce: java -cp C:\work\ZooCode\temp_scripts\tla2tools.jar tlc2.TLC -deadlock -metadir C:\work\ZooCode\temp_scripts\tlc-meta-2707 -config <cfg> ChangeJournalQueue.tla

EXTENDS Naturals, FiniteSets

CONSTANTS Mode, MaxCalls

Calls == 1..MaxCalls

\* st: phase per call. pred: predecessor call id (0 if none). slot: current map entry (0 if pruned).
\* snap: journal entries read by each call. journal: visible entries. renamed: entries past rename.
\* resolved: entries that returned success. dirExists: directory exists on disk.
\* pendingSync: persistent ancestor sync obligation. created: per-attempt mkdir creation flag.
\* confirmedSync: per-process flag marking ancestor syncs confirmed for this path.
\* ancSynced: ancestor directory entry was durably synced.
VARIABLES st, pred, slot, snap, journal, renamed, resolved, dirExists, pendingSync, confirmedSync, created, ancSynced
vars == <<st, pred, slot, snap, journal, renamed, resolved, dirExists, pendingSync, confirmedSync, created, ancSynced>>

ActiveCalls == {i \in Calls : st[i] \in {"read", "write", "sync"}}

\* Release a direct waiter when its predecessor settles. ThenOnly drops waiters after failure.
NextStFor(base, i, outcome) ==
    LET ws == {w \in Calls : base[w] = "wait" /\ pred[w] = i}
        wake == ~(Mode = "ThenOnly" /\ outcome = "failed")
    IN [c \in Calls |->
        IF c = i THEN outcome
        ELSE IF wake /\ c \in ws THEN "read"
        ELSE base[c]]

\* Prune the map entry on settlement. BlindDelete drops the entry even when a newer call owns it.
NextSlot(i) ==
    IF Mode = "BlindDelete" THEN 0
    ELSE IF slot = i THEN 0 ELSE slot

Init ==
    /\ st = [i \in Calls |-> "new"]
    /\ pred = [i \in Calls |-> 0]
    /\ slot = 0
    /\ snap = [i \in Calls |-> {}]
    /\ journal = {}
    /\ renamed = {}
    /\ resolved = {}
    /\ dirExists = FALSE
    /\ pendingSync = FALSE
    /\ confirmedSync = FALSE
    /\ created = [i \in Calls |-> FALSE]
    /\ ancSynced = FALSE

\* Enqueue calls in id order to remove symmetric arrival permutations.
Enqueue(i) ==
    /\ st[i] = "new"
    /\ IF i = 1 THEN TRUE ELSE st[i - 1] # "new"
    /\ pred' = [pred EXCEPT ![i] = slot]
    /\ slot' = i
    /\ st' = [st EXCEPT ![i] = IF slot = 0 THEN "read" ELSE "wait"]
    /\ UNCHANGED <<snap, journal, renamed, resolved, dirExists, pendingSync, confirmedSync, created, ancSynced>>

\* Run mkdir and read the current journal snapshot before write.
\* On POSIX AsWritten, enqueue ancestors when mkdir created the directory or when
\* this process has not yet confirmed ancestor syncs for this path.
ReadAndMkdir(i) ==
    /\ st[i] = "read"
    /\ dirExists' = TRUE
    /\ pendingSync' = IF Mode = "DropPendingSync" THEN pendingSync
                      ELSE pendingSync \/ ~dirExists \/ ~confirmedSync
    /\ confirmedSync' = IF ~dirExists THEN FALSE ELSE confirmedSync
    /\ created' = [created EXCEPT ![i] = ~dirExists]
    /\ snap' = [snap EXCEPT ![i] = journal]
    /\ st' = [st EXCEPT ![i] = "write"]
    /\ UNCHANGED <<pred, slot, journal, renamed, resolved, ancSynced>>

\* Complete atomic rename and enter directory sync phase.
Rename(i) ==
    /\ st[i] = "write"
    /\ journal' = snap[i] \cup {i}
    /\ renamed' = renamed \cup {i}
    /\ st' = [st EXCEPT ![i] = "sync"]
    /\ UNCHANGED <<pred, slot, snap, resolved, dirExists, pendingSync, confirmedSync, created, ancSynced>>

\* Pre-rename failure leaves journal unchanged unless CorruptPreRename mutates it.
FailPreRename(i) ==
    /\ st[i] = "write"
    /\ journal' = IF Mode = "CorruptPreRename" THEN journal \cup {i} ELSE journal
    /\ st' = NextStFor(st, i, "failed")
    /\ slot' = NextSlot(i)
    /\ created' = [created EXCEPT ![i] = FALSE]
    /\ UNCHANGED <<pred, snap, renamed, resolved, dirExists, pendingSync, confirmedSync, ancSynced>>

\* Post-rename directory sync succeeds, clearing pending ancestor obligation.
SyncOk(i) ==
    /\ st[i] = "sync"
    /\ ancSynced' = IF Mode = "DropPendingSync" THEN ancSynced \/ created[i]
                    ELSE ancSynced \/ pendingSync
    /\ pendingSync' = IF Mode = "DropPendingSync" THEN pendingSync ELSE FALSE
    /\ confirmedSync' = IF Mode = "DropPendingSync" THEN confirmedSync ELSE TRUE
    /\ resolved' = resolved \cup {i}
    /\ st' = NextStFor(st, i, "done")
    /\ slot' = NextSlot(i)
    /\ created' = [created EXCEPT ![i] = FALSE]
    /\ UNCHANGED <<pred, snap, journal, renamed, dirExists>>

\* Post-rename directory sync fails: the renamed journal stays visible and pendingSync stays set.
FailPostRenameSync(i) ==
    /\ st[i] = "sync"
    /\ st' = NextStFor(st, i, "failed")
    /\ slot' = NextSlot(i)
    /\ created' = [created EXCEPT ![i] = FALSE]
    /\ UNCHANGED <<pred, snap, journal, renamed, resolved, dirExists, pendingSync, confirmedSync, ancSynced>>

\* Simulate a process restart when idle: in-memory sync tracking is lost, disk state stays.
Restart ==
    /\ ActiveCalls = {}
    /\ \A c \in Calls : st[c] # "wait"
    /\ pendingSync \/ confirmedSync
    /\ pendingSync' = FALSE
    /\ confirmedSync' = FALSE
    /\ UNCHANGED <<st, pred, slot, snap, journal, renamed, resolved, dirExists, created, ancSynced>>

Next ==
    \/ Restart
    \/ \E i \in Calls :
        \/ Enqueue(i)
        \/ ReadAndMkdir(i)
        \/ Rename(i)
        \/ FailPreRename(i)
        \/ SyncOk(i)
        \/ FailPostRenameSync(i)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ st \in [Calls -> {"new", "wait", "read", "write", "sync", "done", "failed"}]
    /\ pred \in [Calls -> 0..MaxCalls]
    /\ slot \in 0..MaxCalls
    /\ snap \in [Calls -> SUBSET Calls]
    /\ journal \subseteq Calls
    /\ renamed \subseteq Calls
    /\ resolved \subseteq Calls
    /\ dirExists \in BOOLEAN
    /\ pendingSync \in BOOLEAN
    /\ confirmedSync \in BOOLEAN
    /\ created \in [Calls -> BOOLEAN]
    /\ ancSynced \in BOOLEAN

NoConcurrentRuns == Cardinality(ActiveCalls) <= 1

NoLostUpdate == \A i \in renamed : i \in journal

NoStrandedWaiter ==
    \A i \in Calls :
        st[i] = "wait" => (pred[i] # 0 /\ st[pred[i]] \in {"wait", "read", "write", "sync"})

ResolvedHasSyncedAncestors == (resolved # {}) => ancSynced

PreRenameFailureUnchanged == journal \subseteq renamed

====
