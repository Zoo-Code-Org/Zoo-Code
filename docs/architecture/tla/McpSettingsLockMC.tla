---- MODULE McpSettingsLockMC ----
\* Model-checking settings for McpSettingsLock.
EXTENDS McpSettingsLock

WritersMC == {"w1", "w2"}
FieldsMC == {"f1", "f2", "g1", "g2"}
FieldOfMC(w) == IF w = "w1" THEN "g1" ELSE "g2"

\* Base values. The fixed code rejects partial updates.
\* The fixed code reconciles the runtime after each write.
PartialCreatesBase(w) == FALSE
ReconcilesBase(w) == TRUE

\* Sabotage: a partial update recreates a deleted server as a phantom.
PartialCreatesSabotage(w) == TRUE

\* Sabotage: the write skips the runtime reconcile step.
ReconcilesSabotage(w) == FALSE

====
