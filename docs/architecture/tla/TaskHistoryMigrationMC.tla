---- MODULE TaskHistoryMigrationMC ----
\* Sabotage operator values for the variant configs.
EXTENDS TaskHistoryMigration
NoSweepEnabled == FALSE
NoVerifyEnabled == FALSE
NoBackupEnabled == FALSE
StaleResurrectEnabled == TRUE
NoCompareGuardEnabled == FALSE
PeerOverwriteEnabled == FALSE
====
