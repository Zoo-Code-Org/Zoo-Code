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
(* - An entry appended by a downgrade while the sweep awaits is deleted    *)
(*   by the clear. The clear must compare the current blob with the array  *)
(*   it read and keep the blob when they differ. Invariant:                *)
(*   AppendedEntryNeverLost. (CR 2873 thread 4814458162, added.)           *)
(*                                                                         *)
(* Model: a startup runs initialize and migration in one action. The       *)
(* sweep is a chain of separate actions - SweepRead, VerifyEntries,        *)
(* BackupWrite, ReadBackCheck, ClearBlob - because the code awaits         *)
(* between them. DowngradeAppend and PeerClear interleave between any two  *)
(* sweep actions. A sweep whose migration fails keeps the marker unset     *)
(* and the blob. An orphan entry has no task directory; migration cannot   *)
(* write it, and the backup preserves it. Orphans do not block a sweep.    *)
(* DowngradeAppend models an old build that re-writes the legacy list      *)
(* while the marker is set. Entries appended during a sweep window are     *)
(* tracked in appendedAfterRead. BackupWrite merges the existing backup    *)
(* content, so a peer sweep cannot erase entries an earlier sweep backed   *)
(* up (an orphan can exist only there). PeerOverwrite models the old       *)
(* overwrite and must fail ClearRequiresBackup.                            *)
(*                                                                         *)
(* Constants: SweepEnabled, VerifyEnabled, BackupEnabled,                  *)
(* CompareGuardEnabled and PeerMergeEnabled guard the fix.                 *)
(* ResurrectEnabled enables a stale write-back for the sabotage check.     *)
(* MaxStartups bounds the retries. BackupWrite and ReadBackCheck also      *)
(* explore an io-failure outcome that keeps the blob.                      *)
(*                                                                         *)
(* Replay: ClineProvider.taskHistory.spec.ts sweeps the blob after a       *)
(* verified migration and keeps it on an unverified entry, on a backup     *)
(* failure, when the blob changed during the sweep, and after a peer       *)
(* clear. The uninitialized fallback reads the sweep backup and retries a  *)
(* transient read error. The sweep tests fail on the pre-fix code.         *)
(* legacyTaskHistoryBlob.spec.ts is the property test of the pure          *)
(* sweep decision and the backup merge.                                    *)
(*                                                                         *)
(* Result: fixed holds. NoSweep, the pre-fix behavior, fails               *)
(* SweptWhenVerifiable. NoVerify fails ClearRequiresVerification.          *)
(* NoBackup fails ClearRequiresBackup. StaleResurrect fails                *)
(* PeerClearedStaysCleared. NoCompareGuard fails AppendedEntryNeverLost.   *)
(* PeerOverwrite fails ClearRequiresBackup. Each variant run violates its  *)
(* named invariant only. State counts are in the PR evidence.              *)
(* Cost: about 1 minute for all seven configs on 4 cores.                  *)
(* Review ratchet (CR 2873 round 1): 2 covered, 4 added, 2 gap.            *)
(* Added: 4814458162 (mid-sweep append guard), 4814458143 (sweep action    *)
(* split), 4814458148 (backup io-failure outcomes), 4814458149 (backup     *)
(* content check). Covered: 4814458152 (the verify keep semantics already  *)
(* holds the blob on any unconfirmable entry; the access-error fix is a    *)
(* code path change), 4814458157 (failure outcomes modeled; the matching   *)
(* negative tests land in the same commit). Gap: 4814458155 (test-suite    *)
(* setup, no modeled behavior), 4814458167 (fallback read retry is a       *)
(* read-resilience path outside the sweep machine; the oracle rule keeps   *)
(* it out of the model and a regression test pins it).                     *)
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

VARIABLES blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk
vars == <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk>>

Held(ids, storeSet) == (ids \cap dirs) \subseteq storeSet

Init ==
  /\ blob \in SUBSET Ids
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

(* First startup: initialize the store, migrate entries whose task
   directories exist, set the marker, then open the sweep with a read. *)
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
      ELSE /\ sweepPhase' = "none"
           /\ readSnapshot' = readSnapshot)
  /\ UNCHANGED <<blob, dirs, backup, cleared, verifiedAtClear, peerCleared, clearedSet, appendedAfterRead, backupOk>>

(* A startup whose migration fails. The marker stays unset, the blob
   stays, and the next startup retries. *)
A1MigrationFails ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk>>

(* A later startup with the marker already set. Migration is skipped and
   the sweep opens with a fresh read of the current blob, so entries an
   earlier sweep kept become visible to verification. *)
RetrySweep ==
  /\ attempts < MaxStartups
  /\ initialized
  /\ marker
  /\ attempts' = attempts + 1
  /\ store' = store
  /\ (IF SweepEnabled /\ blob # {}
      THEN /\ sweepPhase' = "read"
           /\ readSnapshot' = blob
           /\ appendedAfterRead' = {}
      ELSE /\ sweepPhase' = "none"
           /\ readSnapshot' = readSnapshot
           /\ appendedAfterRead' = appendedAfterRead)
  /\ UNCHANGED <<blob, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, clearedSet, backupOk>>

(* Sweep step 2: verify every read entry against the file store. An
   unconfirmed entry stops the sweep and keeps the blob. *)
VerifyEntries ==
  /\ sweepPhase = "read"
  /\ sweepPhase' = (IF ~VerifyEnabled \/ Held(readSnapshot, store) THEN "verified" ELSE "none")
  /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead, backupOk>>

(* Sweep step 3: write the backup. The write merges the existing backup
   content, so entries only an earlier sweep backed up survive. The write
   can fail; the blob stays and a later startup retries. *)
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
  /\ UNCHANGED <<blob, store, dirs, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead>>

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
  /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, readSnapshot, clearedSet, appendedAfterRead>>

(* Sweep step 5: clear the blob. The clear compares the CURRENT blob
   with the array the sweep read; an append during the awaits keeps the
   blob for the next startup. *)
ClearBlob ==
  /\ sweepPhase = "checked"
  /\ (IF ~CompareGuardEnabled \/ blob = readSnapshot
      THEN /\ blob' = {}
           /\ cleared' = TRUE
           /\ clearedSet' = blob
           /\ verifiedAtClear' = Held(blob, store)
      ELSE /\ blob' = blob
           /\ cleared' = cleared
           /\ clearedSet' = clearedSet
           /\ verifiedAtClear' = verifiedAtClear)
  /\ sweepPhase' = "none"
  /\ UNCHANGED <<store, dirs, backup, marker, initialized, peerCleared, attempts, readSnapshot, appendedAfterRead, backupOk>>

(* A peer window completed its own verified sweep between our actions.
   It deletes the shared blob and merges what it saw into the shared
   backup file. *)
PeerClear ==
  /\ marker
  /\ blob # {}
  /\ blob' = {}
  /\ backup' = (IF PeerMergeEnabled THEN backup \cup blob ELSE blob)
  /\ peerCleared' = TRUE
  /\ UNCHANGED <<store, dirs, marker, initialized, cleared, verifiedAtClear, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk>>

(* An old build re-writes the legacy list while the marker is set. Its
   entries were never migrated, so they are not held by the store. An
   append during a sweep window is tracked in appendedAfterRead. *)
DowngradeAppend ==
  /\ marker
  /\ ~peerCleared
  /\ attempts < MaxStartups
  /\ \E id \in Ids \ blob :
        /\ blob' = blob \cup {id}
        /\ appendedAfterRead' = (IF sweepPhase # "none" THEN appendedAfterRead \cup {id} ELSE appendedAfterRead)
        /\ UNCHANGED <<store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, backupOk>>

(* Sabotage only: a buggy variant writes a stale in-memory array back
   after a peer cleared the shared blob. *)
Resurrect ==
  /\ ResurrectEnabled
  /\ peerCleared
  /\ blob' = Ids
  /\ UNCHANGED <<store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts, sweepPhase, readSnapshot, clearedSet, appendedAfterRead, backupOk>>

Next ==
  A1 \/ A1MigrationFails \/ RetrySweep \/ VerifyEntries \/ BackupWrite
  \/ ReadBackCheck \/ ClearBlob \/ PeerClear \/ DowngradeAppend \/ Resurrect

Spec == Init /\ [][Next]_vars

TypeOK ==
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

(* No startup that finished a verified migration leaves the blob behind
   without a reason. A blob that survives is unverified, or the sweep
   kept it because the blob changed after the read, or the last backup
   cycle failed. *)
SweptWhenVerifiable ==
  (initialized /\ attempts >= MaxStartups /\ backupOk /\ sweepPhase = "none") =>
    (\/ blob = {}
     \/ ~Held(blob, store)
     \/ (blob # readSnapshot /\ readSnapshot # {}))

(* A sweep only clears after every entry with a task directory is held
   by the file store. *)
ClearRequiresVerification == cleared => verifiedAtClear

(* A sweep only clears after the backup holds the full content it
   removes. *)
ClearRequiresBackup == cleared => clearedSet \subseteq backup

(* After a peer cleared the shared blob, no stale write-back fills it. *)
PeerClearedStaysCleared == ~(
  peerCleared /\ blob # {})

(* No entry appended while the sweep was awaiting is ever cleared. The
   clear guard must compare the current blob with the read snapshot. *)
AppendedEntryNeverLost ==
  appendedAfterRead \cap clearedSet = {}

====
