---- MODULE TaskHistoryMigration ----
(***************************************************************************)
(* Source: ClineProvider.initializeTaskHistoryStore reads the legacy       *)
(* globalState "taskHistory" array and sets the                            *)
(* taskHistoryMigratedToFiles marker after TaskHistoryStore migration.     *)
(* Sink: globalState.update("taskHistory", undefined) after a verified     *)
(* migration, and the uninitialized getTaskHistoryItem fallback read.      *)
(*                                                                         *)
(* Failure: the legacy taskHistory blob survives a startup that completed  *)
(* a verified migration, so it weighs globalState down forever.            *)
(* Invariant: SweptWhenVerifiable.                                         *)
(*                                                                         *)
(* Other failures this spec guards:                                        *)
(* - A sweep clears the blob while a blob entry whose task directory       *)
(*   exists is not held by the file store. Unverified history must never   *)
(*   be deleted. Invariant: ClearRequiresVerification.                     *)
(* - A sweep clears the blob before a backup holds its full content.       *)
(*   Invariant: ClearRequiresBackup.                                       *)
(* - A stale in-memory array is written back after a peer window cleared   *)
(*   the shared blob. Invariant: PeerClearedStaysCleared.                  *)
(* - An entry that a downgrade appended and whose change notification has  *)
(*   reached this window's cache during the sweep is deleted. The clear    *)
(*   must compare the cached blob with the array the sweep read and keep  *)
(*   the blob when they differ. Invariant: AppendedEntryNeverLost.         *)
(*   (CR 2873 thread 4814458162, added.)                                   *)
(*                                                                         *)
(* Model: a startup runs initialize and migration in one action. The       *)
(* sweep is a chain of separate actions - SweepRead via A1 and             *)
(* RetrySweep, VerifyEntries, BackupWrite, ReadBackCheck, ClearRequest,    *)
(* ClearCommit - because the code awaits between them, and the storage     *)
(* write of the delete request lands later still. The compare and the      *)
(* delete request run in one synchronous sequence, so they are one         *)
(* action (ClearRequest). The globalState       *)
(* key is modeled as two variables: `shared` is the shared storage all     *)
(* windows write, `blob` is this window's cached view that `get`           *)
(* returns (VS Code extHostMemento). SyncCache models the change           *)
(* notification that copies shared into the cache, with a delay.           *)
(* DowngradeAppend writes shared only; until SyncCache runs, the sweep     *)
(* cannot see the entry. PeerClear is a peer window's own verified         *)
(* sweep: it deletes shared and merges what it saw into the shared         *)
(* backup file. BackupWrite runs read-merge-write as one atomic step       *)
(* (safeWriteJson merge callback under the advisory lock), so a peer       *)
(* sweep cannot erase entries an earlier backup holds. BackupWrite and     *)
(* ReadBackCheck also explore an io-failure outcome that keeps the blob.   *)
(* ClearCommit also explores a rejected clear write: shared keeps the      *)
(* blob, clearFailed marks the retained verified state, and a later        *)
(* startup re-sweeps it (RetrySweep re-runs the whole chain).              *)
(*                                                                         *)
(* Residual race (documented, not fixable at this API level): an entry      *)
(* that reaches shared storage while the delete request is in flight -      *)
(* between ClearRequest and ClearCommit - is removed without a backup,      *)
(* whether it arrived before the compare (hidden by the stale cache) or     *)
(* in the request window. VS Code Memento has no compare-and-delete         *)
(* primitive (extHostMemento.ts: update schedules an unconditional write),  *)
(* so the guard can only cover entries whose notification reached the cache *)
(* before the compare. The window is the smallest the API allows, and a     *)
(* later startup's fresh cache re-reads shared and sweeps anything that     *)
(* arrived later.                                                           *)
(*                                                                         *)
(* Constants: SweepEnabled, VerifyEnabled, BackupEnabled,                  *)
(* CompareGuardEnabled and PeerMergeEnabled guard the fix.                 *)
(* ResurrectEnabled enables a stale write-back for the sabotage check.     *)
(* MaxStartups bounds the retries. readHappened marks that a sweep read     *)
(* ran, so the beyond-snapshot escape of SweptWhenVerifiable cannot hide    *)
(* the pre-fix behavior.                                                    *)
(*                                                                         *)
(* Replay: ClineProvider.taskHistory.spec.ts sweeps the blob after a       *)
(* verified migration and keeps it on an unverified entry, on a backup     *)
(* failure, when the cached blob changed during the sweep, and after a     *)
(* peer clear. The uninitialized fallback reads the sweep backup and       *)
(* retries a transient read error. The sweep tests fail on the pre-fix     *)
(* code. legacyTaskHistoryBlob.spec.ts is the property test of the pure    *)
(* sweep decision and the backup merge.                                    *)
(*                                                                         *)
(* Result: fixed holds. NoSweep, the pre-fix behavior, fails               *)
(* SweptWhenVerifiable. NoVerify fails ClearRequiresVerification.          *)
(* NoBackup fails ClearRequiresBackup. StaleResurrect fails                *)
(* PeerClearedStaysCleared. NoCompareGuard fails AppendedEntryNeverLost.   *)
(* PeerOverwrite fails ClearRequiresBackup. Each variant run violates its  *)
(* named invariant only. State counts are in the PR evidence.              *)
(* Cost: about 2 minutes for all seven configs on 4 cores.                 *)
(* Review ratchet (CR 2873 round 2): 1 covered, 3 added, 2 gap.            *)
(* Added: 4814652338 (DowngradeAppend at MaxStartups), 4814651913 (cached  *)
(* view vs shared storage with delayed notification), 4814653507 (backup   *)
(* read-merge-write under the advisory lock, modeled atomic). Covered:     *)
(* 4814651541 (test-side      *)
(* precision fixes; the behavior they pin is already modeled by the        *)
(* ReadBackCheck failure outcome and the BackupWrite ordering). Gap:       *)
(* the documented residual race above (no CAS primitive on Memento),       *)
(* 4814458155 (test-suite setup, no modeled behavior), 4814458167          *)
(* (fallback read retry is a read-resilience path outside the sweep        *)
(* machine; a regression test pins it).                                    *)
(* Review ratchet (CR 2873 round 3): 1 covered, 1 added, 1 gap. Added:     *)
(* 4814856207 + 4814856220 (the scheduled storage write is its own         *)
(* ClearCommit step, with the request-window append). Covered: 4814856631  *)
(* two-sweep interleaving (BackupWrite's atomic locked merge already       *)
(* covers it; a regression test lands in the same commit). Gap:            *)
(* 4814856631 non-array backup content (the model's backup is a set of     *)
(* ids; the content-type check lives in the code plus a regression test).  *)
(* Review ratchet (CR 2873 round 4): 2 covered, 2 added, 2 gap. Added:     *)
(* 4814737817 (ClearCommit failure branch + the clearFailed escape in      *)
(* SweptWhenVerifiable; the escape reads a variable set only by that       *)
(* branch, so it cannot hold vacuously), 4814936082 (lateArrivals and      *)
(* clearFailed join vars, so [][Next]_vars constrains every declared       *)
(* variable during stuttering) and 4815042563 (RetrySweep blocked while    *)
(* sweepPhase = "requested"; the code awaits the delete, so a startup      *)
(* cannot overlap a pending clear write). Covered: 4814737827 (the backup  *)
(* read-merge-write already runs inside safeWriteJson's advisory lock via  *)
(* the merge callback - commit 57fd66ebd closed it before this round; the  *)
(* model has described BackupWrite as one atomic locked step since round   *)
(* 2), 4814936085 (test-side: the doubles must use the real writer via     *)
(* vi.importActual; the pinned behavior is already modeled by the          *)
(* BackupWrite and ReadBackCheck failure outcomes). Gap: 4814737822 (the   *)
(* id-less multiplicity of the backup array sits below the set-of-ids      *)
(* abstraction; mergeLegacyBackup now matches identical id-less records    *)
(* one-for-one and regression tests pin the repeated merge), 4815042571    *)
(* (the fallback lookup cache is a read path outside the sweep machine;    *)
(* getLegacyBackupItem now re-reads after a cached miss, regression test   *)
(* pins it).                                                               *)
(* Review ratchet (CR 2873 round 5): 1 covered, 1 added, 4 gap. Added:     *)
(* 4816587007 (the input domain admits marker = TRUE at startup: Init      *)
(* draws the marker and A1 skips the migration update, so the model also   *)
(* checks the keep-when-unverified order on already-migrated inputs).      *)
(* Covered: 4816471340 (Windows drive-anchor normalization of the test     *)
(* fixture root; the model has no path strings, and the harness fix landed *)
(* in commit 73475ef88 with the platform jobs green). Gap: 4816587009      *)
(* (the custom storage root is a setting read outside the sweep machine;   *)
(* the backup root is resolved per access and a regression test pins the   *)
(* runtime change), 4816587011 (interrupted-replacement recovery is the    *)
(* writer's domain; getLegacyBackupItem reads through                      *)
(* readFileWithMissingRetry and a recovery-file regression test pins it),  *)
(* 4816587015 (mode/profile persistence writes a full-item snapshot        *)
(* outside the sweep machine; the store-held path updates the field under  *)
(* the store lock and regression tests pin the preserved cost), 4816587019 *)
(* (the fallback authority recheck is a read-ordering rule outside the     *)
(* sweep machine; a regression test pins it).                              *)
(***************************************************************************)
EXTENDS Integers

MaxStartups == 2
SweepEnabled == TRUE
VerifyEnabled == TRUE
BackupEnabled == TRUE
CompareGuardEnabled == TRUE
PeerMergeEnabled == TRUE
ResurrectEnabled == FALSE

Ids == {"t1", "t2"}

VARIABLES shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals, clearFailed
vars == <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals, clearFailed>>

Held(ids, storeSet) == (ids \cap dirs) \subseteq storeSet

Init ==
  /\ shared \in SUBSET Ids
  /\ blob = shared
  /\ store \in SUBSET Ids
  /\ dirs \in SUBSET Ids
  /\ backup = {}
  /\ marker \in BOOLEAN
  /\ initialized = FALSE
  /\ cleared = FALSE
  /\ verifiedAtClear = FALSE
  /\ peerCleared = FALSE
  /\ attempts = 0
  /\ sweepPhase = "none"
  /\ readSnapshot = {}
  /\ clearedSet = {}
  /\ appendedAfterRead = {}
  /\ backupOk = TRUE
  /\ compareOk = TRUE
  /\ readHappened = FALSE
  /\ lateArrivals = {}
  /\ clearFailed = FALSE

(* First startup: initialize the store, migrate entries whose task
   directories exist, set the marker, then open the sweep with a read
   of the cached blob. A provider can also start with the marker
   already set; migration is skipped and the store stays empty, so the
   sweep keeps the unverified blob (CR 2873 thread 4816587007). *)
A1 ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ marker' = TRUE
  /\ initialized' = TRUE
  /\ store' = (IF marker THEN store ELSE store \cup (blob \cap dirs))
  /\ (IF SweepEnabled /\ blob # {}
      THEN /\ sweepPhase' = "read"
           /\ readSnapshot' = blob
           /\ readHappened' = TRUE
      ELSE /\ sweepPhase' = "none"
           /\ readSnapshot' = readSnapshot
           /\ readHappened' = readHappened)
  /\ UNCHANGED <<shared, blob, dirs, backup, cleared, verifiedAtClear, peerCleared, clearedSet, appendedAfterRead, backupOk, compareOk, lateArrivals, clearFailed>>

(* A startup whose migration fails. The marker stays unset, the blob
   stays, and the next startup retries. *)
A1MigrationFails ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals, clearFailed>>

(* A later startup with the marker already set. Migration is skipped and
   the sweep opens with a fresh read of the cached blob, so entries an
   earlier sweep kept become visible to verification. A fresh cache in a
   new window sees shared as it is. A startup cannot run while a clear
   write is pending: the code awaits the delete inside the startup flow,
   so RetrySweep is blocked while sweepPhase = "requested" and the
   pending request cannot be dropped by an interleaved retry (CR 2873
   thread 4815042563). *)
RetrySweep ==
  /\ attempts < MaxStartups
  /\ initialized
  /\ marker
  /\ sweepPhase # "requested"
  /\ attempts' = attempts + 1
  /\ store' = store
  /\ blob' = shared
  /\ (IF SweepEnabled /\ blob' # {}
      THEN /\ sweepPhase' = "read"
           /\ readSnapshot' = blob'
           /\ appendedAfterRead' = {}
           /\ clearedSet' = {}
           /\ readHappened' = TRUE
      ELSE /\ sweepPhase' = "none"
           /\ readSnapshot' = readSnapshot
           /\ appendedAfterRead' = appendedAfterRead
           /\ clearedSet' = clearedSet
           /\ readHappened' = readHappened)
  /\ UNCHANGED <<shared, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, backupOk, compareOk, lateArrivals, clearFailed>>

(* The change notification catches this window's cache up with the
   shared storage. It can run at any time, with any delay. An entry
   that becomes visible while the sweep is still before its compare is
   one the guard protects; after the delete request it is part of the
   documented residual race, so it is not flagged. *)
SyncCache ==
  /\ blob # shared
  /\ blob' = shared
  /\ appendedAfterRead' = (IF sweepPhase # "none" /\ sweepPhase # "requested" THEN appendedAfterRead \cup (shared \ blob) ELSE appendedAfterRead)
  /\ UNCHANGED <<shared, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, backupOk, compareOk, readHappened, lateArrivals, clearFailed>>

(* Sweep step 2: verify every read entry against the file store. An
   unconfirmed entry stops the sweep and keeps the blob. *)
VerifyEntries ==
  /\ sweepPhase = "read"
  /\ sweepPhase' = (IF ~VerifyEnabled \/ Held(readSnapshot, store) THEN "verified" ELSE "none")
  /\ UNCHANGED <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals, clearFailed>>

(* Sweep step 3: write the backup. The read-merge-write runs as one
   atomic step under the advisory lock (safeWriteJson merge callback),
   so a concurrent sweep cannot merge against the same old content. The
   write merges the existing backup content, so entries only an earlier
   backup holds survive. The write can fail; the blob stays and a later
   startup retries. *)
BackupWrite ==
  /\ sweepPhase = "verified"
  /\ \E ok \in BOOLEAN :
       (IF ok
        THEN /\ backup' = (IF BackupEnabled THEN backup \cup readSnapshot ELSE backup)
             /\ sweepPhase' = "backed"
             /\ backupOk' = backupOk
        ELSE /\ backup' = backup
             /\ sweepPhase' = "none"
             /\ backupOk' = FALSE)
  /\ UNCHANGED <<shared, blob, store, dirs, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, compareOk, readHappened, lateArrivals, clearFailed>>

(* Sweep step 4: read the backup back and compare its content. Without
   the backup requirement the check passes by design; a failed read or a
   content mismatch keeps the blob. *)
ReadBackCheck ==
  /\ sweepPhase = "backed"
  /\ \E ok \in BOOLEAN :
       (IF ~BackupEnabled \/ (ok /\ readSnapshot \subseteq backup)
        THEN /\ sweepPhase' = "checked"
             /\ backupOk' = TRUE
        ELSE /\ sweepPhase' = "none"
             /\ backupOk' = FALSE)
  /\ UNCHANGED <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, compareOk, readHappened, lateArrivals, clearFailed>>

(* Sweep step 5: compare the cached blob and REQUEST the delete. The
   code runs both in one synchronous sequence, so no action interleaves
   between them; update() also flips this window's cache at once. *)
ClearRequest ==
  /\ sweepPhase = "checked"
  /\ LET ok == (~CompareGuardEnabled \/ blob = readSnapshot)
     IN /\ compareOk' = ok
        /\ (IF ok
            THEN /\ blob' = {}
                 /\ cleared' = TRUE
                 /\ clearedSet' = blob
                 /\ verifiedAtClear' = Held(blob, store)
                 /\ sweepPhase' = "requested"
            ELSE /\ blob' = blob
                 /\ cleared' = cleared
                 /\ clearedSet' = clearedSet
                 /\ verifiedAtClear' = verifiedAtClear
                 /\ sweepPhase' = "none")
  /\ UNCHANGED <<shared, store, dirs, backup, marker, initialized, peerCleared, attempts, readSnapshot, appendedAfterRead, backupOk, readHappened, lateArrivals, clearFailed>>

(* Sweep step 6: the scheduled write reaches shared storage. VS Code
   schedules the storage write, so a downgrade append can land in
   shared between the request and this step; such an entry is removed
   without a backup. That is the documented residual race: an append
   that only ever lives in shared between the request and the commit is
   invisible to this window's cache, so no compare can protect it and
   Memento offers no compare-and-delete primitive. The next startup's
   fresh cache re-reads shared and sweeps anything that arrives later
   (a cleared entry re-appended by the downgrade is backed up again by
   the merge). *)
ClearCommit ==
  /\ sweepPhase = "requested"
  /\ \E ok \in BOOLEAN :
       (IF ok
        THEN /\ shared' = {}
             /\ clearFailed' = clearFailed
        ELSE /\ shared' = shared
             /\ clearFailed' = TRUE)
  /\ sweepPhase' = "none"
  /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals>>

(* A peer window completed its own verified sweep between our actions.
   It deletes the shared blob and merges what it saw into the shared
   backup file. This window's cache stays stale until SyncCache. *)
PeerClear ==
  /\ marker
  /\ shared # {}
  /\ shared' = {}
  /\ backup' = (IF PeerMergeEnabled THEN backup \cup shared ELSE shared)
  /\ peerCleared' = TRUE
  /\ UNCHANGED <<blob, store, dirs, marker, initialized, cleared, verifiedAtClear, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals, clearFailed>>

(* An old build re-writes the legacy list in shared storage while the
   marker is set. Its entries were never migrated, so they are not held
   by the store. This window's cache learns of it only via SyncCache; an
   entry that arrives during a sweep window is tracked in
   appendedAfterRead. *)
DowngradeAppend ==
  /\ marker
  /\ ~peerCleared
  /\ \E id \in Ids \ shared :
        /\ shared' = shared \cup {id}
        /\ lateArrivals' = lateArrivals \cup {id}
        /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, clearFailed>>

(* Sabotage only: a buggy variant writes a stale in-memory array back
   after a peer cleared the shared blob. *)
Resurrect ==
  /\ ResurrectEnabled
  /\ peerCleared
  /\ shared' = Ids
  /\ blob' = Ids
  /\ UNCHANGED <<store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals, clearFailed>>

Next ==
  A1 \/ A1MigrationFails \/ RetrySweep \/ SyncCache \/ VerifyEntries \/ BackupWrite
  \/ ReadBackCheck \/ ClearRequest \/ ClearCommit \/ PeerClear \/ DowngradeAppend \/ Resurrect

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ shared \subseteq Ids
  /\ blob \subseteq Ids
  /\ store \subseteq Ids
  /\ dirs \subseteq Ids
  /\ backup \subseteq Ids
  /\ marker \in BOOLEAN
  /\ initialized \in BOOLEAN
  /\ cleared \in BOOLEAN
  /\ verifiedAtClear \in BOOLEAN
  /\ peerCleared \in BOOLEAN
  /\ attempts \leq MaxStartups
  /\ sweepPhase \in {"none", "read", "verified", "backed", "checked", "requested"}
  /\ readSnapshot \subseteq Ids
  /\ clearedSet \subseteq Ids
  /\ appendedAfterRead \subseteq Ids
  /\ backupOk \in BOOLEAN
  /\ compareOk \in BOOLEAN
  /\ readHappened \in BOOLEAN
  /\ lateArrivals \subseteq Ids
  /\ clearFailed \in BOOLEAN

(* No startup that finished a verified migration leaves the blob behind
   without a reason, judged on the shared storage. A blob that survives
   is unverified, or the sweep kept it because the cached blob changed
   after the read, or the last backup cycle failed. *)
SweptWhenVerifiable ==
  (initialized /\ attempts >= MaxStartups /\ backupOk /\ sweepPhase = "none") =>
    (\/ shared = {}
     \/ ~Held(shared, store)
     \/ (shared # readSnapshot /\ readHappened)
     \/ shared \subseteq lateArrivals
     \/ clearFailed)   \* CR 2873 thread 4814737817: the clear write failed; the blob stays for a later startup.

(* A sweep only clears after every entry with a task directory is held
   by the file store. *)
ClearRequiresVerification == cleared => verifiedAtClear

(* A sweep only clears after the backup holds the full content it
   removes from this window's view. *)
ClearRequiresBackup == cleared => clearedSet \subseteq backup

(* After a peer cleared the shared blob, no stale write-back fills it. *)
PeerClearedStaysCleared == ~(
  peerCleared /\ shared # {})

(* No entry whose change notification reached this window's cache during
   the sweep is ever cleared. The compare guard must run before the
   delete. An entry that is still only in shared storage at delete time
   is the documented residual race; SyncCache brings it into the cache
   of a later startup, which then sweeps it safely. *)
AppendedEntryNeverLost ==
  appendedAfterRead \cap clearedSet = {}

====
