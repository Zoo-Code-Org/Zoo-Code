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
(* RetrySweep, VerifyEntries, BackupWrite, ReadBackCheck, CompareBlob,     *)
(* ClearBlob - because the code awaits between them. The globalState       *)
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
(*                                                                         *)
(* Residual race (documented, not fixable at this API level): an entry      *)
(* appended to shared after the compare but before the delete request      *)
(* reaches shared storage is removed without a backup. VS Code Memento     *)
(* has no compare-and-delete primitive (extHostMemento.ts: update          *)
(* schedules an unconditional write), so the guard can only cover entries  *)
(* the cache has already seen. The compare and the delete request are      *)
(* adjacent synchronous calls, which is the smallest window the API        *)
(* allows. A later startup re-reads shared through a fresh cache and       *)
(* sweeps any entry that arrives later.                                    *)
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
(* Added: 4814652338 (DowngradeAppend at MaxStartups; compare and delete   *)
(* split into two actions), 4814651913 (cached view vs shared storage      *)
(* with delayed notification), 4814653507 (backup read-merge-write under   *)
(* the advisory lock, modeled atomic). Covered: 4814651541 (test-side      *)
(* precision fixes; the behavior they pin is already modeled by the        *)
(* ReadBackCheck failure outcome and the BackupWrite ordering). Gap:       *)
(* the documented residual race above (no CAS primitive on Memento),       *)
(* 4814458155 (test-suite setup, no modeled behavior), 4814458167          *)
(* (fallback read retry is a read-resilience path outside the sweep        *)
(* machine; a regression test pins it).                                    *)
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

VARIABLES shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals
vars == <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened>>

Held(ids, storeSet) == (ids \cap dirs) \subseteq storeSet

Init ==
  /\ shared \in SUBSET Ids
  /\ blob = shared
  /\ store \in SUBSET Ids
  /\ dirs \in SUBSET Ids
  /\ backup = {}
  /\ marker = FALSE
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

(* First startup: initialize the store, migrate entries whose task
   directories exist, set the marker, then open the sweep with a read
   of the cached blob. *)
A1 ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ marker' = TRUE
  /\ initialized' = TRUE
  /\ store' = store \cup (blob \cap dirs)
  /\ (IF SweepEnabled /\ blob # {}
      THEN /\ sweepPhase' = "read"
           /\ readSnapshot' = blob
           /\ readHappened' = TRUE
      ELSE /\ sweepPhase' = "none"
           /\ readSnapshot' = readSnapshot
           /\ readHappened' = readHappened)
  /\ UNCHANGED <<shared, blob, dirs, backup, cleared, verifiedAtClear, peerCleared, clearedSet, appendedAfterRead, backupOk, compareOk, lateArrivals>>

(* A startup whose migration fails. The marker stays unset, the blob
   stays, and the next startup retries. *)
A1MigrationFails ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals>>

(* A later startup with the marker already set. Migration is skipped and
   the sweep opens with a fresh read of the cached blob, so entries an
   earlier sweep kept become visible to verification. A fresh cache in a
   new window sees shared as it is. *)
RetrySweep ==
  /\ attempts < MaxStartups
  /\ initialized
  /\ marker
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
  /\ UNCHANGED <<shared, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, backupOk, compareOk, lateArrivals>>

(* The change notification catches this window's cache up with the
   shared storage. It can run at any time, with any delay. *)
SyncCache ==
  /\ blob # shared
  /\ blob' = shared
  /\ appendedAfterRead' = (IF sweepPhase # "none" THEN appendedAfterRead \cup (shared \ blob) ELSE appendedAfterRead)
  /\ UNCHANGED <<shared, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, backupOk, compareOk, readHappened, lateArrivals>>

(* Sweep step 2: verify every read entry against the file store. An
   unconfirmed entry stops the sweep and keeps the blob. *)
VerifyEntries ==
  /\ sweepPhase = "read"
  /\ sweepPhase' = (IF ~VerifyEnabled \/ Held(readSnapshot, store) THEN "verified" ELSE "none")
  /\ UNCHANGED <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals>>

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
  /\ UNCHANGED <<shared, blob, store, dirs, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, compareOk, readHappened, lateArrivals>>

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
  /\ UNCHANGED <<shared, blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, compareOk, readHappened, lateArrivals>>

(* Sweep step 5: compare the cached blob with the array the sweep read
   and request the delete. The code runs both in one synchronous
   sequence, so no action interleaves between them; the delete removes
   the shared key while the compare sees only this window's cache, and
   a shared-only append that the cache has not synced is the documented
   residual race. *)
ClearBlob ==
  /\ sweepPhase = "checked"
  /\ LET ok == (~CompareGuardEnabled \/ blob = readSnapshot)
     IN /\ compareOk' = ok
        /\ (IF ok
            THEN /\ shared' = {}
                 /\ blob' = {}
                 /\ cleared' = TRUE
                 /\ clearedSet' = blob
                 /\ verifiedAtClear' = Held(blob, store)
            ELSE /\ shared' = shared
                 /\ blob' = blob
                 /\ cleared' = cleared
                 /\ clearedSet' = clearedSet
                 /\ verifiedAtClear' = verifiedAtClear)
  /\ sweepPhase' = "none"
  /\ UNCHANGED <<store, dirs, backup, marker, initialized, peerCleared, attempts, readSnapshot, appendedAfterRead, backupOk, readHappened, lateArrivals>>

(* A peer window completed its own verified sweep between our actions.
   It deletes the shared blob and merges what it saw into the shared
   backup file. This window's cache stays stale until SyncCache. *)
PeerClear ==
  /\ marker
  /\ shared # {}
  /\ shared' = {}
  /\ backup' = (IF PeerMergeEnabled THEN backup \cup shared ELSE shared)
  /\ peerCleared' = TRUE
  /\ UNCHANGED <<blob, store, dirs, marker, initialized, cleared, verifiedAtClear, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals>>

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
        /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened>>

(* Sabotage only: a buggy variant writes a stale in-memory array back
   after a peer cleared the shared blob. *)
Resurrect ==
  /\ ResurrectEnabled
  /\ peerCleared
  /\ shared' = Ids
  /\ blob' = Ids
  /\ UNCHANGED <<store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk, compareOk, readHappened, lateArrivals>>

Next ==
  A1 \/ A1MigrationFails \/ RetrySweep \/ SyncCache \/ VerifyEntries \/ BackupWrite
  \/ ReadBackCheck \/ ClearBlob \/ PeerClear \/ DowngradeAppend \/ Resurrect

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
  /\ sweepPhase \in {"none", "read", "verified", "backed", "checked"}
  /\ readSnapshot \subseteq Ids
  /\ clearedSet \subseteq Ids
  /\ appendedAfterRead \subseteq Ids
  /\ backupOk \in BOOLEAN
  /\ compareOk \in BOOLEAN
  /\ readHappened \in BOOLEAN
  /\ lateArrivals \subseteq Ids

(* No startup that finished a verified migration leaves the blob behind
   without a reason, judged on the shared storage. A blob that survives
   is unverified, or the sweep kept it because the cached blob changed
   after the read, or the last backup cycle failed. *)
SweptWhenVerifiable ==
  (initialized /\ attempts >= MaxStartups /\ backupOk /\ sweepPhase = "none") =>
    (\/ shared = {}
     \/ ~Held(shared, store)
     \/ (shared # readSnapshot /\ readHappened)
     \/ shared \subseteq lateArrivals)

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
