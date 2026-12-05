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
\* Second change (PR 1321, review thread 4793464968): get() and getAll() read the host cache, so a
\* reconcile that kept this host's record also kept the record it read away from every reader. A
\* history reader then reported this host's field after the file already carried the peer field.
\* Invariant PeerUpdateReachesReaders: after a reconcile read a peer field beside a record this host
\* holds, a host read reports the peer field. The host read falls back to the cache only after this
\* host saved, settled or re-based, which is the save baseline the next delta is measured against.
\* Mode ReadersStayBlind: the scan keeps the cache, which is the baseline rule, but the readers keep
\* reading the cache. That is the code before this change and the sabotage for the new invariant.
\* Expect: Fixed holds PeerUpdateReachesReaders with the three older invariants. ReadersStayBlind
\* fails PeerUpdateReachesReaders and holds the other three, which isolates the reader half from the
\* baseline half. The three older sabotage modes keep their verdicts; RefreshEvicts now fails the new
\* invariant too, because dropping the live entry leaves the reader view empty while scannedPeerField
\* is set. SettleAdopts is not expected to touch the new invariant.
\* Not modeled for this change: the mtime skip that decides when a scan re-reads, task ids, and the
\* delete path that drops a reader view. One record and one reader view are enough to show the order.
\* Result (second change): Fixed holds PeerUpdateReachesReaders with the three older invariants in 22
\* states. ReadersStayBlind fails PeerUpdateReachesReaders in 6 states and holds the other three, so
\* the counterexample is the reader half alone: HostSave, then PeerSave, then Reconcile. RefreshEvicts
\* fails the new invariant in 7 states too: the scan drops the live entry, so a reader has nothing to
\* report while the witness that a peer field was scanned is still set. That extra failure was not
\* expected. RefreshAdopts and SettleAdopts hold the new invariant, as expected, because both publish
\* what the scan read. check.sh runs the five configs: HistoryStoreCache.cfg passes and the four
\* variants fail, and the script exits 0.
\* The per-invariant state counts of the first change moved after the two new state variables joined
\* the state: RefreshAdopts 17 to 18 (the stale-save count stayed 14), RefreshEvicts 18 to 20, 18 to 20
\* and 25 to 27, and SettleAdopts 8 to 11 and 12 to 19. Every verdict stayed where the first change
\* recorded it.
\* Cost (second change): 30 TLC runs - 25 per-invariant runs over the five modes, four probe runs and
\* four bisection runs while diagnosing a TLC quirk, then one check.sh run of the five configs. A
\* per-invariant run takes 0.8 to 1.1 seconds and a five-config check.sh run 5.2 seconds, java start
\* included; the eight diagnosis runs took 0.2 to 1.1 seconds each. TLC once reported "Successor state
\* is not assigned" for an action that assigns a variable the empty tuple inside IF ... THEN ... ELSE;
\* writing the two assignments inside the branches fixed it. That
\* is a tool report, not a finding about the store. Agent time is not measured.
\* Property test (second change): src/core/task-persistence/__tests__/TaskHistoryStore.spec.ts, five rows
\* inside describe("reconcile()"). "publishes a peer record to the readers after a scan without
\* re-basing the save baseline" is the trace above: the scan reads the peer record, the reader reports
\* it, the cache does not. "drops the published record when a later scan finds the file equal to the
\* baseline" covers the Reconcile-equal branch that clears the reader view. "lets a forced refresh
\* re-base the record a plain scan had only published" covers the forced mode writing the baseline.
\* "stops applying a published record to the list once this host writes its own" and "stops answering a
\* single read from a published record once this host writes its own" cover the reader view stopping
\* when the baseline object is gone. All five are red on the parent file and green here. Four sabotage
\* runs pin them line by line: deleting the drop leaves a row red, dropping the forced-refresh test from
\* the branch choice leaves one red, forcing the list guard reds one, and forcing the read guard reds
\* two. The replay matches the model trace: the scan reads the peer record, the reader reports it, the
\* cache does not.
\* Review ratchet (second change): 1 covered, 1 added, 0 gap. PR 1321 thread 4793464968 is added:
\* the first version of this spec had no reader view, so it could not express the finding. The
\* baseline half of the same thread was covered by HostRecordIsItsOwnBaseline on the first version.
\* Third change (PR #2846, review thread 4804929990): get() and getAll() return the record a scan
\* read from disk, but the save baseline stayed the older cached record, so upsertCore built its
\* delta against that cache. A caller that read a peer-updated record, changed one unrelated field,
\* and saved wrote the peer's values back over a newer peer write - the thread's pendingAction A, B,
\* C example. Before the reader view existed the scan made the published record the baseline, so a
\* save from that record excluded the peer's field and the overwrite did not occur.
\* Action PeerSave2: the peer writes a second field value after the scan published the first.
\* Action ViewSave: a reader spreads the published record, changes its own title, and saves; the
\* save diffs the reader view, so the published field is unchanged by the caller and does not ride
\* the delta over the newer peer value. Invariant PublishedSaveKeepsPeerField: after such a save
\* the newer peer field is still on disk. Mode ViewSaveFromCache: the save diffs the stale cache
\* baseline and writes the published field back over the newer peer value - the code before the fix
\* and the sabotage for the new invariant.
\* Guards: ViewSave needs ~saved, ~settled and ~viewSaved, and StaleSave gains ~viewSaved, so one
\* save observable fires per trace. PeerUpdateReachesReaders gains ~viewSaved: a save from the
\* reader view replaces the reader view with what was written, so the publish half of that
\* invariant is checked only on traces without such a save. Its equality also widens from "peer"
\* to any peer value: PeerSave2 moves the field to "peer2" while the scanned flag stays set, so
\* the old body would fail on a trace where the peer wrote twice before the next scan.
\* ReadersStayBlind still fails the widened body - its reader holds "own". PeerFieldSurvivesStaleSave's
\* consequent widens the same way for the same reason; the four sabotaged modes still fail it.
\* PeerSave's guard also requires the field to be outside the peer2 family: a later first-value write
\* would revert the field PublishedSaveKeepsPeerField pins, and the peer's second value is the one
\* the post-save scenario keeps writing. HostRecordIsItsOwnBaseline's pin stops at a reader-view save:
\* that save replaces the cache with what was written, and the written record is the new baseline.
\* Expect: Fixed holds all six invariants. ViewSaveFromCache fails PublishedSaveKeepsPeerField and
\* holds the other five, which isolates the save-baseline half from the reader half. ReadersStayBlind,
\* RefreshAdopts, RefreshEvicts and SettleAdopts keep their recorded verdicts and hold the new
\* invariant: ViewSave needs a published reader view and a second peer value, and the view-base
\* branch keeps the peer field whatever the mode.
\* Not modeled for this change: task ids, the record lock, the mtime skip, the peer cache, record
\* creation and removal, and every field but the two the failure needs. One record, one reader view
\* and two peer field values are enough to show the order.
\* Result (third change): Fixed holds all six invariants in 64 states. ViewSaveFromCache fails
\* PublishedSaveKeepsPeerField in 11 states and holds the other five - the per-invariant runs confirm
\* it - so the counterexample is the save-baseline half alone: HostSave, PeerSave, PeerSave2,
\* Reconcile, then a save spread from the published record writes the published field back over the
\* newer peer value. ReadersStayBlind, RefreshAdopts, RefreshEvicts and SettleAdopts keep their
\* recorded verdicts (7, 19, 31 and 15 distinct states) and hold the new invariant. Four failures
\* were model-only, found by the model rather than the review: PeerSave2 made the old "= peer" bodies
\* of PeerUpdateReachesReaders and PeerFieldSurvivesStaleSave fail, a settle after a reader-view save
\* made HostRecordIsItsOwnBaseline fail, and a first-value peer write after ViewSave made
\* PublishedSaveKeepsPeerField fail; the Guards paragraph above records each widening or guard.
\* check.sh runs the six configs: HistoryStoreCache.cfg passes and the five variants fail, and the
\* script exits 0.
\* Review ratchet (third change): 1 covered, 1 added, 0 gap. PR #2846 thread 4804929990: the
\* baseline half (the save baseline stays this host's record) is covered by
\* HostRecordIsItsOwnBaseline; the reader-save half is added as PublishedSaveKeepsPeerField, because
\* the first version of this spec had no save-from-the-reader-view action and could not express it.
\* Property test (third change): src/core/task-persistence/__tests__/TaskHistoryStore.spec.ts, the
\* row "keeps a newer peer field when a save spreads the published record" inside describe("reconcile()"),
\* red on the parent file and green here. The two stale-save rows now assert the persisted disk
\* status, and the safeWriteJson mock honors the merge callback so the rows exercise the real merge.
\* Cost (third change): 16 TLC runs - five check.sh runs (four while diagnosing the four model-only
\* failures, one green), five manual runs to read each violation trace, six per-invariant runs over
\* ViewSaveFromCache. A manual or per-invariant run takes under a second and a six-config check.sh
\* run about six seconds, java start included. Agent time is not measured.
\* Fourth change (PR #2846, CR walkthrough row "Persistence Integrity = ERROR (lost-update)"):
\* saveBaseline collapsed the whole save onto the cache baseline as soon as one key disputed, so a
\* save disputing one field also carried the reader view's values for the fields the caller never
\* touched and wrote them over the peer's post-scan values. The fix prices the delta per key against
\* the reader view: saveDelta keeps a key only when the incoming value differs from the view and,
\* while the view disagrees with the cache, also differs from the cache.
\* Model: PeerSave2 now moves the title beside the field (the peer's post-scan write touches both),
\* ViewSaveDisputed spreads the published record and disputes the field to "peer3" while leaving the
\* title at the published value, and DisputedSaveKeepsPostScanPeerField pins that the post-scan title
\* survives the save. PublishedSaveKeepsPeerField is now scoped to saves whose title is "own" (the
\* ViewSave shape) so the disputed save does not falsify it, and PeerTitle is gated on ~viewSaved so
\* a peer auto title written after a save cannot read as the save having lost the title. Per-config
\* state counts moved with that scoping: 90/7/20/35/16/10/11.
\* Expect: Fixed holds all seven invariants; ViewSaveDisputedFromCache (the collapse rule) fails
\* DisputedSaveKeepsPostScanPeerField and holds the other six.
\* Result: Fixed passes in 90 distinct states; ViewSaveDisputedFromCache fails
\* DisputedSaveKeepsPostScanPeerField in 10 states - the collapse writes the view's title back over
\* the peer's post-scan "peer2" title - and holds the other six; the five older variants keep their
\* fail verdicts with moved counts. check.sh exits 0 over the seven configs.
\* Review ratchet (fourth change): 1 covered, 1 added, 1 gap. Covered: PublishedSaveKeepsPeerField
\* (third change, thread 4804929990) covers the view-base half of the same save path. Added:
\* DisputedSaveKeepsPostScanPeerField for the CR walkthrough lost-update row (no thread id yet, the
\* row text stands in). Gap: the stale-snapshot clause of saveDelta (a key whose incoming value still
\* equals the cache baseline drops out) is not modeled - the spec has no pre-publish snapshot variable.
\* Property test (fourth change): TaskHistoryStore.spec.ts, describe("save against the reader view
\* (lost-update defense)"): the get() row and the getAll() row are red on the parent file (saveBaseline)
\* with "peer summary" vs "peer summary 2" and green here; the stale-snapshot row pins the published
\* record against a pre-publish save. Negative control: stashing TaskHistoryStore.ts fails the two
\* rows and leaves 50 passing.
\* Cost (fourth change): 9 TLC runs - three check.sh runs over seven configs (first six-config shape,
\* two scoped reruns after model fixes), three per-config traces (Fixed violation, PeerTitle leak,
\* discriminator check), four edit-and-rerun cycles. A check.sh run is about six seconds, java start
\* included. Agent time is not measured.


CONSTANT Mode

VARIABLE hostCache, hostRead, scannedPeerField, disk, hostSnap, settled, saved, viewSaved
vars == <<hostCache, hostRead, scannedPeerField, disk, hostSnap, settled, saved, viewSaved>>

\* "own" is the value this host wrote. "peer" and "peer2" are the values the other host wrote, in
\* scan order. "none" is unset.
FieldVals == {"own", "peer", "peer2", "peer3", "none"}
Record == [field: FieldVals, title: FieldVals]
NoRecord == <<>>

TypeOK == /\ hostCache \in Record \cup {NoRecord} /\ hostRead \in Record \cup {NoRecord}
          /\ disk \in Record \cup {NoRecord} /\ hostSnap \in Record \cup {NoRecord}
          /\ scannedPeerField \in BOOLEAN /\ settled \in BOOLEAN /\ saved \in BOOLEAN
          /\ viewSaved \in BOOLEAN

Init == /\ hostCache = NoRecord /\ hostRead = NoRecord /\ scannedPeerField = FALSE
        /\ disk = NoRecord /\ hostSnap = NoRecord /\ settled = FALSE /\ saved = FALSE
        /\ viewSaved = FALSE

\* This host saves its own field value. Its cache and the snapshot it holds both read "own" after.
HostSave ==
    /\ hostSnap = NoRecord
    /\ disk' = [field |-> "own", title |-> "none"]
    /\ hostCache' = [field |-> "own", title |-> "none"]
    /\ hostSnap' = [field |-> "own", title |-> "none"]
    /\ hostRead' = [field |-> "own", title |-> "none"]
    /\ UNCHANGED <<settled, saved, scannedPeerField, viewSaved>>

\* The other host saves its field value onto the same record. Its own cache is not a variable: only
\* the shared file and this host's cache enter the invariants. The first-value write happens only
\* from a clean field: once the peer wrote its second value the field stays in the peer2 family, so
\* a save from the reader view is not later reverted by a first-value write.
PeerSave ==
    /\ disk # NoRecord
    /\ disk.field # "peer"
    /\ disk.field # "peer2"
    /\ disk' = [field |-> "peer", title |-> disk.title]
    /\ UNCHANGED <<hostCache, hostRead, scannedPeerField, hostSnap, settled, saved, viewSaved>>

\* The other host writes a second field value after a scan published the first. The reader view
\* keeps the published value until the next scan, a settle or a save replaces it.
PeerSave2 ==
    /\ disk # NoRecord
    /\ disk.field # "peer2"
    /\ disk' = [field |-> "peer2", title |-> "peer2"]
    /\ UNCHANGED <<hostCache, hostRead, scannedPeerField, hostSnap, settled, saved, viewSaved>>

\* The other host sets the auto title. A settle by this host then reads it and skips its own write.
PeerTitle ==
    /\ disk # NoRecord
    /\ disk.title # "peer"
    /\ ~viewSaved
    /\ disk' = [field |-> disk.field, title |-> "peer"]
    /\ UNCHANGED <<hostCache, hostRead, scannedPeerField, hostSnap, settled, saved, viewSaved>>

\* A reconcile scans the task directory. It adopts a record this host lacks in every mode, and it
\* publishes what it read to the reader view. ReadersStayBlind is the code before the second change:
\* the cache keeps this host's record, and a reader still reads the cache.
Reconcile ==
    /\ disk # NoRecord
    /\ (   /\ Mode = "RefreshAdopts"
           /\ hostCache' = disk
           /\ hostRead' = disk
       \/ /\ Mode = "RefreshEvicts"
           /\ IF hostCache # NoRecord
                 THEN /\ hostCache' = NoRecord
                      /\ hostRead' = NoRecord
                 ELSE /\ hostCache' = disk
                      /\ hostRead' = disk
       \/ /\ Mode = "ReadersStayBlind"
           /\ IF hostCache = NoRecord THEN hostCache' = disk ELSE UNCHANGED hostCache
           /\ hostRead' = IF hostCache = NoRecord THEN disk ELSE hostCache
       \/ /\ (Mode = "Fixed" \/ Mode = "SettleAdopts" \/ Mode = "ViewSaveFromCache")
           /\ IF hostCache = NoRecord THEN hostCache' = disk ELSE UNCHANGED hostCache
           /\ hostRead' = disk
       )
    /\ scannedPeerField' = IF disk.field = "peer" THEN TRUE ELSE scannedPeerField
    /\ UNCHANGED <<disk, hostSnap, settled, saved, viewSaved>>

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
    /\ hostRead' = hostCache'
    /\ scannedPeerField' = FALSE
    /\ settled' = TRUE
    /\ UNCHANGED <<disk, hostSnap, saved, viewSaved>>

\* This host saves the snapshot it took before the peer write. A delta holds a field only when the
\* snapshot differs from this host's cache, so a cache that keeps its own value writes nothing back.
StaleSave ==
    /\ hostSnap # NoRecord
    /\ disk # NoRecord
    /\ disk.field = "peer"
    /\ ~saved
    /\ ~viewSaved
    /\ disk' = IF hostCache # NoRecord /\ hostSnap.field # hostCache.field
                  THEN [disk EXCEPT !.field = hostSnap.field]
                  ELSE disk
    /\ hostCache' = disk'
    /\ hostRead' = disk'
    /\ scannedPeerField' = FALSE
    /\ saved' = TRUE
    /\ UNCHANGED <<hostSnap, settled, viewSaved>>

\* A reader spreads the record the scan published, changes its own title, and saves. The save diffs
\* the reader view: the published field is unchanged by the caller, so it does not ride the delta
\* over the peer value written after the scan. ViewSaveFromCache is the code before that fix: the
\* save diffs the stale cache baseline and writes the published field back over the newer peer value.
ViewSave ==
    /\ hostRead # NoRecord
    /\ disk # NoRecord
    /\ disk.field = "peer2"
    /\ ~saved
    /\ ~settled
    /\ ~viewSaved
    /\ disk' = IF Mode = "ViewSaveFromCache"
                  THEN [disk EXCEPT !.field = hostRead.field, !.title = "own"]
                  ELSE [disk EXCEPT !.title = "own"]
    /\ hostCache' = disk'
    /\ hostRead' = disk'
    /\ scannedPeerField' = scannedPeerField
    /\ viewSaved' = TRUE
    /\ UNCHANGED <<hostSnap, settled, saved>>

\* A reader spreads the published record, contends its own field to "none" and leaves the title at
\* the published value. The per-key delta carries only the contended field, so the title the peer
\* moved after the scan stays on disk. ViewSaveDisputedFromCache is the collapse rule: one disputed
\* key sends the whole delta against the stale cache baseline, so the untouched title rides the
\* scan-time published value back over the newer peer value.
ViewSaveDisputed ==
    /\ hostRead # NoRecord
    /\ disk # NoRecord
    /\ disk.field = "peer2"
    /\ disk.title = "peer2"
    /\ ~saved
    /\ ~settled
    /\ ~viewSaved
    /\ disk' = IF Mode = "ViewSaveDisputedFromCache"
                  THEN [disk EXCEPT !.field = "peer3", !.title = hostRead.title]
                  ELSE [disk EXCEPT !.field = "peer3"]
    /\ hostCache' = disk'
    /\ hostRead' = disk'
    /\ scannedPeerField' = scannedPeerField
    /\ viewSaved' = TRUE
    /\ UNCHANGED <<hostSnap, settled, saved>>

Next == HostSave \/ PeerSave \/ PeerSave2 \/ PeerTitle \/ Reconcile \/ Settle \/ StaleSave \/ ViewSave \/ ViewSaveDisputed

Spec == Init /\ [][Next]_vars

\* Half one of the policy: the cache a later delta is measured against keeps this host's value.
\* A save from the reader view replaces the cache with what was written, and that record is the new
\* baseline - its field is what PublishedSaveKeepsPeerField pins - so the pin stops at that save.
HostRecordIsItsOwnBaseline ==
    IF settled /\ ~saved /\ ~viewSaved THEN hostCache # NoRecord /\ hostCache.field = "own" ELSE TRUE

\* Half two: skipping the write must not lose the peer auto title.
PeerTitleCopiesIntoHost ==
    IF settled /\ ~saved THEN hostCache # NoRecord /\ hostCache.title = "peer" ELSE TRUE

\* The consequence: saving the stale snapshot must not put this host's old value back on disk. The
\* field stays a peer value, whichever the peer wrote last: PeerSave2 can move it after the stale
\* save, and the sabotaged modes still fail - their stale save writes "own" back.
PeerFieldSurvivesStaleSave == IF saved THEN disk # NoRecord /\ disk.field # "own" /\ disk.field # "none" ELSE TRUE

\* The reader half of the second change: what the scan read must reach a host read, and it may fall
\* back to this host's record only when this host saved or settled, which replaces the reader view.
PeerUpdateReachesReaders ==
    IF scannedPeerField /\ ~viewSaved
        THEN hostRead # NoRecord /\ hostRead.field # "own" /\ hostRead.field # "none"
        ELSE TRUE

\* The save-baseline half of the third change: a save spread from the published record keeps the
\* newer peer field on disk instead of writing the published value back over it.
PublishedSaveKeepsPeerField == (viewSaved /\ disk.title = "own") => (disk # NoRecord /\ disk.field = "peer2")

\* The fourth change: a disputed save carries only the keys the caller changed, so a save that
\* contends one field keeps the title the peer moved after the scan instead of writing the
\* scan-time published value back over it.
DisputedSaveKeepsPostScanPeerField ==
    (viewSaved /\ disk.field = "peer3") => (disk.title = "peer2")

====
