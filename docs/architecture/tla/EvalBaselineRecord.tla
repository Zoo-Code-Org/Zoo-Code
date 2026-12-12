---- MODULE EvalBaselineRecord ----
\* Shared oracle for loadBaseline, validateBaselineRecord, and parseBaselineProposal.
\* Failure: invalid records reach reporting or promotion. ReportsVerified rejects that case.
\* Cost: one predicate shared by two models. The JSON validator remains an oracle.
AcceptRecord(integrity, enforce) == ~enforce \/ integrity
====
