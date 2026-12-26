---- MODULE TranscriptRecoveryMC ----
EXTENDS TranscriptRecovery

Bound == Cardinality(pending \cup finished) <= 2
====
