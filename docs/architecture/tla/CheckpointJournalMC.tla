---- MODULE CheckpointJournalMC ----
EXTENDS CheckpointJournal
BlankTailRejectsMode == "BlankTailRejects"
ConcurrentAppendMode == "ConcurrentAppend"
FailedAppendMutatesMode == "FailedAppendMutates"
====
