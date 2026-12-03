---- MODULE HistoryStoreCache ----
\* Models the per-host cache of TaskHistoryStore (src/core/task-persistence/TaskHistoryStore.ts).
\* Source: the other host saves a field and sets the auto title on the same record. Sink: reconcile
\* writes the cache, the settle path of setAutoTitleIfAbsent copies a field, and upsert reads the
\* cache to build the delta of its next save. Production starts a reconcile from the file watcher
\* 500 ms after a write event, so a reconcile can land inside another host's write sequence.
\* Failure: the watcher reconcile replaced a record this host held with the peer record. The host's
\* next save then diffed against the peer record, so this host's older field value went back out over
\* the peer value. CI job 144242012101 on PR 1321 shows it on Windows, where the check is slow enough
\* for the debounce to land inside it. One task file is shared by two extension hosts.
\* Invariant HostRecordIsItsOwnBaseline: after a skipped auto title settles, the host cache still
\* holds the field this host wrote. That cache is what the next write delta is measured against.
\* Invariant PeerTitleCopiesIntoHost: the settle copies the peer auto title into the host cache.
\* Invariant PeerFieldSurvivesStaleSave: the host save after the settle keeps the peer field on disk.
\* Modes: Fixed - reconcile adds a record the host lacks and keeps a record it holds. RefreshAdopts -
\* reconcile replaces a record the host holds. RefreshEvicts - the watcher sees the file gone during a
\* rename, the entry is dropped, and the settle then adopts the peer record it read. SettleAdopts -
\* the settle copies the whole peer record instead of only the auto title.
\* Expect: Fixed holds all three invariants. RefreshAdopts, RefreshEvicts and SettleAdopts each fail
\* HostRecordIsItsOwnBaseline and PeerFieldSurvivesStaleSave. PeerTitleCopiesIntoHost is expected to
\* hold in every mode: the fix copies the peer title, and no sabotage removes that copy.
\* Not modeled: task ids, the record lock, the mtime skip that decides when a reconcile re-reads, the
\* peer cache, record creation and removal, and every field but the two the failure needs.
\* Result: Fixed holds all three invariants in 11 states. Each run takes 1.5 to 2.4 seconds, java start
\* included. RefreshAdopts fails HostRecordIsItsOwnBaseline in 17 states and PeerFieldSurvivesStaleSave
\* in 14 states, and holds PeerTitleCopiesIntoHost in 25 states: adopting the peer record does not lose
\* the peer title, so the title half is not what breaks. RefreshEvicts fails all three: HostRecordIs
\* ItsOwnBaseline and PeerTitleCopiesIntoHost in 18 states and PeerFieldSurvivesStaleSave in 25 states.
\* The extra failure was not expected. Dropping the live entry leaves the host holding no record after
\* a settle, which is the third observable: the host read returns nothing until a later scan adds it.
\* SettleAdopts fails HostRecordIsItsOwnBaseline in 8 states and PeerFieldSurvivesStaleSave in 12 states
\* and holds PeerTitleCopiesIntoHost in 14 states. check.sh runs the four configs and exits 0.
\* Replay: the RefreshAdopts trace (host save, peer save, peer title, reconcile, settle) is the failing
\* row on the parent code. Run with the parent file it fails at the cache read; run with this change it
\* passes. The scratch probe showed the same values with a 700 ms wait for the real watcher debounce.
\* Review: 0 covered, 1 added, 0 gap. Added: CI job 144242012101 (PR 1321, run 47103197306). No review
\* thread exists for it yet, so the run id stands in place of a thread id in the commit message body.
\* Near model: scripts/check-task-store-concurrency.ts offers a refresh that replaces a whole host cache
\* with the disk record, so it encodes the pre-change rule and no invariant of it pins this baseline.
\* Cost: 20 TLC runs in all: 12 per-invariant runs, then two check.sh runs of four configs each.
\* Each run takes 0.8 to 3.8 seconds, java start included.
\* Agent time is not measured.
\* Property test: src/core/task-persistence/__tests__/TaskHistoryStore.realConcurrency.spec.ts, the
\* row "keeps this host's own record as the baseline when a reconciliation runs around it".

CONSTANT Mode

VARIABLE hostCache, disk, hostSnap, settled, saved
vars == <<hostCache, disk, hostSnap, settled, saved>>

\* "own" is the value this host wrote. "peer" is the value the other host wrote. "none" is unset.
FieldVals == {"own", "peer", "none"}
Record == [field: FieldVals, title: FieldVals]
NoRecord == <<>>

TypeOK == /\ hostCache \in Record \cup {NoRecord} /\ disk \in Record \cup {NoRecord}
          /\ hostSnap \in Record \cup {NoRecord} /\ settled \in BOOLEAN /\ saved \in BOOLEAN

Init == /\ hostCache = NoRecord /\ disk = NoRecord /\ hostSnap = NoRecord
        /\ settled = FALSE /\ saved = FALSE

\* This host saves its own field value. Its cache and the snapshot it holds both read "own" after.
HostSave ==
    /\ hostSnap = NoRecord
    /\ disk' = [field |-> "own", title |-> "none"]
    /\ hostCache' = [field |-> "own", title |-> "none"]
    /\ hostSnap' = [field |-> "own", title |-> "none"]
    /\ UNCHANGED <<settled, saved>>

\* The other host saves its field value onto the same record. Its own cache is not a variable: only
\* the shared file and this host's cache enter the invariants.
PeerSave ==
    /\ disk # NoRecord
    /\ disk.field # "peer"
    /\ disk' = [field |-> "peer", title |-> disk.title]
    /\ UNCHANGED <<hostCache, hostSnap, settled, saved>>

\* The other host sets the auto title. A settle by this host then reads it and skips its own write.
PeerTitle ==
    /\ disk # NoRecord
    /\ disk.title # "peer"
    /\ disk' = [field |-> disk.field, title |-> "peer"]
    /\ UNCHANGED <<hostCache, hostSnap, settled, saved>>

\* A reconcile scans the task directory. It adopts a record this host lacks in every mode.
Reconcile ==
    /\ disk # NoRecord
    /\ (   /\ Mode = "RefreshAdopts"
           /\ hostCache' = disk
       \/ /\ Mode = "RefreshEvicts"
           /\ hostCache' = IF hostCache # NoRecord THEN NoRecord ELSE disk
       \/ /\ (Mode = "Fixed" \/ Mode = "SettleAdopts")
           /\ IF hostCache = NoRecord THEN hostCache' = disk ELSE UNCHANGED hostCache
       )
    /\ UNCHANGED <<disk, hostSnap, settled, saved>>

\* The settle path of setAutoTitleIfAbsent: the record carries a peer auto title, so this host skips
\* its write and copies only auto title into its cache. With nothing cached it adopts what it read.
Settle ==
    /\ hostSnap # NoRecord
    /\ disk # NoRecord
    /\ disk.title = "peer"
    /\ ~settled
    /\ hostCache' = IF hostCache = NoRecord THEN disk
                       ELSE IF Mode = "SettleAdopts" THEN disk
                            ELSE [hostCache EXCEPT !.title = disk.title]
    /\ settled' = TRUE
    /\ UNCHANGED <<disk, hostSnap, saved>>

\* This host saves the snapshot it took before the peer write. A delta holds a field only when the
\* snapshot differs from this host's cache, so a cache that keeps its own value writes nothing back.
StaleSave ==
    /\ hostSnap # NoRecord
    /\ disk # NoRecord
    /\ disk.field = "peer"
    /\ ~saved
    /\ disk' = IF hostCache # NoRecord /\ hostSnap.field # hostCache.field
                  THEN [disk EXCEPT !.field = hostSnap.field]
                  ELSE disk
    /\ hostCache' = disk'
    /\ saved' = TRUE
    /\ UNCHANGED <<hostSnap, settled>>

Next == HostSave \/ PeerSave \/ PeerTitle \/ Reconcile \/ Settle \/ StaleSave

Spec == Init /\ [][Next]_vars

\* Half one of the policy: the cache a later delta is measured against keeps this host's value.
HostRecordIsItsOwnBaseline ==
    IF settled /\ ~saved THEN hostCache # NoRecord /\ hostCache.field = "own" ELSE TRUE

\* Half two: skipping the write must not lose the peer auto title.
PeerTitleCopiesIntoHost ==
    IF settled /\ ~saved THEN hostCache # NoRecord /\ hostCache.title = "peer" ELSE TRUE

\* The consequence: saving the stale snapshot must not put this host's old value back on disk.
PeerFieldSurvivesStaleSave == IF saved THEN disk # NoRecord /\ disk.field = "peer" ELSE TRUE

====
