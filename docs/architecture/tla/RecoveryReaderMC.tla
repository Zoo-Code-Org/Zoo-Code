---- MODULE RecoveryReaderMC ----
EXTENDS RecoveryReader
DropBackupsOnIoFailureMode == "DropBackupsOnIoFailure"
RecoverAfterCommitMode == "RecoverAfterCommit"
RestoreNewerLeftoverMode == "RestoreNewerLeftover"
ScanMissesWriterBackupMode == "ScanMissesWriterBackup"
====
