---- MODULE RecoveryReader ----
\* Purpose: jsonFileRecovery.ts recovery readers: leftover scan and restore.
\* Source: recoverMissingJsonFile, deleteJsonFile, recoverInterruptedReplacement (all ON main).

\* Sink: the canonical file a recovery writes, and the backups a recovery keeps or drops.

\* F1: a recovery reader restores a leftover over a newer committed version, so the workspace holds content no completed publish produced.
\* F2: a recovery IO failure drops the committed backups, so a later retry has nothing to recover.

\* F3 (#2452 thread 12): a .safeWriteText.bak_* backup left after a crash is the only copy, but the scan set misses the writer's backup spelling.

\* Invariants: RecoveryRestoresNewestLeftoverOnly, RecoveryIoFailureKeepsBackups, ScanSetCoversWriterBackupName.

\* EXPECTED: base cfg passes clean; RestoreNewerLeftover and RecoverAfterCommit violate RecoveryRestoresNewestLeftoverOnly;
\*   DropBackupsOnIoFailure violates RecoveryIoFailureKeepsBackups; ScanMissesWriterBackup violates ScanSetCoversWriterBackupName.

\* Configs: RecoveryReader.cfg (Mode=Fixed, must pass) plus .RestoreNewerLeftover, .RecoverAfterCommit,
\*   .DropBackupsOnIoFailure, .ScanMissesWriterBackup.

\* Ratchet: 0 covered, 2 added, 2 gap; PR 2965 review round. Added: Commit1 marks superseded (4905719265);
\*   Recover is blocked once backups drop (4905719263). Gaps: 4904987892 and 4904987897 below.

\* gap: 4904987892 (writer backups are not recovery candidates). Recover restores the leftover; making
\*   scanned writer backups eligible candidates is a recovery-model redesign.

\* gap: 4904987897 (.new_ restore). Rejecting replacement-only recovery needs .new_ leftovers distinguished
\*   from committed backups, a recovery-model redesign.

\* Adjacency: WriteChainTargetCheck.tla (branch #1918) holds the recheck half; CheckpointJournal.tla is the journal sibling; StreamReadCancellation.tla is the reference.

\* Result: base cfg passed clean (26 states); every variant violated exactly its assigned invariant.
\* Cost: 5 TLC runs (1 base + 4 variants), each under a minute, one worker.

EXTENDS Integers, FiniteSets

Mode == "Fixed"

\* The scan set the recovery uses. Fixed covers the writer's backup spelling; the
\* ScanMissesWriterBackup reading scans only .new_ and .<basename>.bak_.

ScanSet == IF Mode = "ScanMissesWriterBackup" THEN {".new", ".bak"} ELSE {".new", ".bak", "swb"}

VARIABLES canon, leftover, writerBackup, ioFailed, backups, superseded
vars == <<canon, leftover, writerBackup, ioFailed, backups, superseded>>

Init ==
  /\ canon = "none" /\ leftover = "none" /\ writerBackup = "none"
  /\ ioFailed = FALSE /\ backups = "none" /\ superseded = FALSE

\* The first commit publishes v1 and supersedes any leftover.
Commit1 ==
  /\ canon = "none"
  /\ canon' = "v1" /\ superseded' = TRUE /\ UNCHANGED <<leftover, writerBackup, ioFailed, backups>>

\* A newer commit publishes v2 and supersedes any older leftover.
Commit2 ==
  /\ canon = "v1"
  /\ canon' = "v2" /\ superseded' = TRUE
  /\ UNCHANGED <<leftover, writerBackup, ioFailed, backups>>

\* A crash leaves a stale .new_ leftover behind.
CrashLeftover ==
  /\ leftover = "none"
  /\ leftover' = "L" /\ UNCHANGED <<canon, writerBackup, ioFailed, backups, superseded>>

\* safeWriteText leaves a .safeWriteText.bak_* backup after a crash.
WriterBackup ==
  /\ writerBackup = "none"
  /\ writerBackup' = "swb" /\ UNCHANGED <<canon, leftover, ioFailed, backups, superseded>>

\* The recovery scans and restores a leftover. Fixed restores only while the leftover is still the
\* newest version; a dropped backup blocks recovery. The sabotage modes restore over a newer commit.

Recover ==
  /\ leftover = "L"
  /\ backups # "dropped"
  /\ \/ (Mode = "RestoreNewerLeftover" /\ canon' = "L")
     \/ (Mode = "RecoverAfterCommit" /\ canon = "v2" /\ canon' = "L")
     \/ (Mode \in {"Fixed", "ScanMissesWriterBackup", "DropBackupsOnIoFailure"}
         /\ canon = "none" /\ canon' = "L")
  /\ leftover' = "none"
  /\ UNCHANGED <<writerBackup, ioFailed, backups, superseded>>

\* A recovery IO failure. Fixed keeps the backups for a later retry; DropBackupsOnIoFailure drops them.
IoFailure ==
  /\ ~ioFailed /\ leftover = "L"
  /\ ioFailed' = TRUE
  /\ backups' = IF Mode = "DropBackupsOnIoFailure" THEN "dropped" ELSE "kept"
  /\ UNCHANGED <<canon, leftover, writerBackup, superseded>>

Next ==
  Commit1 \/ Commit2 \/ CrashLeftover \/ WriterBackup \/ Recover \/ IoFailure

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ canon \in {"none", "v1", "v2", "L"}
  /\ leftover \in {"none", "L"}
  /\ writerBackup \in {"none", "swb"}
  /\ ioFailed \in BOOLEAN
  /\ backups \in {"none", "kept", "dropped"}
  /\ superseded \in BOOLEAN

\* F1: a restored leftover is the newest version (no newer commit superseded it).
RecoveryRestoresNewestLeftoverOnly == (canon = "L") => ~superseded

\* F2: a recovery IO failure keeps the backups.
RecoveryIoFailureKeepsBackups == ioFailed => backups = "kept"

\* F3: the scan set covers the writer's backup spelling.
ScanSetCoversWriterBackupName == writerBackup = "swb" => "swb" \in ScanSet

====
