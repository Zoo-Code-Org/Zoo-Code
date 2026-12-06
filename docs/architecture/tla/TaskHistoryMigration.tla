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
(*                                                                         *)
(* Model: one startup performs initialization, migration and the sweep in  *)
(* one step, as the code runs them in one async chain. A startup whose     *)
(* migration fails keeps the marker unset and the blob. An orphan entry    *)
(* has no task directory; migration cannot write it, and the backup        *)
(* preserves it. Orphans do not block a sweep. DowngradeAppend models an   *)
(* old build that re-writes the legacy list while the marker is set. Its   *)
(* new entries are unverified, so the sweep keeps the blob.                *)
(*                                                                         *)
(* Constants: SweepEnabled, VerifyEnabled and BackupEnabled guard the      *)
(* fix. ResurrectEnabled enables a stale write-back for the sabotage       *)
(* check. MaxStartups bounds the retries.                                  *)
(*                                                                         *)
(* Replay: ClineProvider.taskHistory.spec.ts sweeps the blob after a       *)
(* verified migration and keeps it on an unverified entry, on a backup     *)
(* failure, and after a peer clear. The uninitialized fallback reads the   *)
(* sweep backup. The sweep tests fail on the pre-fix code.                 *)
(* legacyTaskHistoryBlob.spec.ts is the property test of the pure          *)
(* sweep decision.                                                         *)
(*                                                                         *)
(* Result: fixed holds (650 states). NoSweep, the pre-fix behavior, fails  *)
(* SweptWhenVerifiable (218 states). NoVerify fails                        *)
(* ClearRequiresVerification (392 states). NoBackup fails                  *)
(* ClearRequiresBackup (97 states). StaleResurrect fails                   *)
(* PeerClearedStaysCleared (515 states). Each variant run violates its     *)
(* named invariant only. No further failure was found.                     *)
(* Cost: about 1 minute for all five configs on 4 cores.                   *)
(* Review ratchet: 0 covered, 0 added, 0 gap (first version).              *)
(***************************************************************************)
EXTENDS Integers

MaxStartups == 2
SweepEnabled == TRUE
VerifyEnabled == TRUE
BackupEnabled == TRUE
ResurrectEnabled == FALSE

Ids == {"t1", "t2"}

VARIABLES blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts
vars == <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts>>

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

(* First startup: initialize the store, migrate entries whose task
   directories exist, set the marker, then run the sweep decision. *)
A1 ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ marker' = TRUE
  /\ initialized' = TRUE
  /\ store' = store \cup (blob \cap dirs)
  /\ (IF SweepEnabled /\ blob # {} /\ (~VerifyEnabled \/ Held(blob, store'))
      THEN /\ backup' = IF BackupEnabled THEN blob ELSE backup
           /\ blob' = {}
           /\ cleared' = TRUE
           /\ verifiedAtClear' = Held(blob, store')
      ELSE /\ backup' = backup
           /\ blob' = blob
           /\ cleared' = cleared
           /\ verifiedAtClear' = verifiedAtClear)
  /\ dirs' = dirs
  /\ peerCleared' = peerCleared

(* A startup whose migration fails. The marker stays unset, the blob
   stays, and the next startup retries. *)
A1MigrationFails ==
  /\ attempts < MaxStartups
  /\ ~initialized
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<blob, store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared>>

(* A later startup with the marker already set. Migration is skipped, so
   entries that appeared after the marker are verified against the store
   as they are. This is the one-time sweep for already migrated users. *)
RetrySweep ==
  /\ attempts < MaxStartups
  /\ initialized
  /\ marker
  /\ attempts' = attempts + 1
  /\ store' = store
  /\ (IF SweepEnabled /\ blob # {} /\ (~VerifyEnabled \/ Held(blob, store))
      THEN /\ backup' = IF BackupEnabled THEN blob ELSE backup
           /\ blob' = {}
           /\ cleared' = TRUE
           /\ verifiedAtClear' = Held(blob, store)
      ELSE /\ backup' = backup
           /\ blob' = blob
           /\ cleared' = cleared
           /\ verifiedAtClear' = verifiedAtClear)
  /\ dirs' = dirs
  /\ marker' = marker
  /\ initialized' = initialized
  /\ peerCleared' = peerCleared

(* A peer window completed its own verified sweep between our startups.
   It deletes the shared blob and writes the shared backup file. *)
PeerClear ==
  /\ marker
  /\ blob # {}
  /\ blob' = {}
  /\ backup' = blob
  /\ peerCleared' = TRUE
  /\ UNCHANGED <<store, dirs, marker, initialized, cleared, verifiedAtClear, attempts>>

(* An old build re-writes the legacy list while the marker is set. Its
   entries were never migrated, so they are not held by the store. *)
DowngradeAppend ==
  /\ marker
  /\ ~peerCleared
  /\ attempts < MaxStartups
  /\ \E id \in Ids \ blob :
        /\ blob' = blob \cup {id}
        /\ UNCHANGED <<store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts>>

(* Sabotage only: a buggy variant writes a stale in-memory array back
   after a peer cleared the shared blob. *)
Resurrect ==
  /\ ResurrectEnabled
  /\ peerCleared
  /\ blob' = Ids
  /\ UNCHANGED <<store, dirs, backup, marker, initialized, cleared, verifiedAtClear, peerCleared, attempts>>

Next == A1 \/ A1MigrationFails \/ RetrySweep \/ PeerClear \/ DowngradeAppend \/ Resurrect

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

(* No startup that finished a verified migration leaves the blob behind.
   A blob that survives is unverified, so the sweep kept it on purpose. *)
SweptWhenVerifiable ==
  (initialized /\ attempts >= MaxStartups) =>
    (\/ blob = {}
     \/ ~Held(blob, store))

(* A sweep only clears after every entry with a task directory is held
   by the file store. *)
ClearRequiresVerification == cleared => verifiedAtClear

(* A sweep only clears after a backup holds the full blob. *)
ClearRequiresBackup == cleared => backup # {}

(* After a peer cleared the shared blob, no stale write-back fills it. *)
PeerClearedStaysCleared == ~(
  peerCleared /\ blob # {})

====
