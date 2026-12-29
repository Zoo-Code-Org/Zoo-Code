---- MODULE Common ----
\* Shared operators for the checkpoint specs. Folder rule 4: extract an operator when a
\* second spec needs it. CheckpointJournalRestore and RollbackResolve read a journal entry here.

NoEntry == "none"
Valid == "valid"
Torn == "torn"
Eids == {"c1", "c2"}
\* ReadEntry: the entry the consumer reads for a recorded id; a missing id reads NoEntry.
ReadEntry(journal, entryId) ==
  IF entryId \in DOMAIN journal THEN journal[entryId] ELSE NoEntry
\* EntryShaped: the read entry exists and is not a torn record.
EntryShaped(e) == e = Valid
====
