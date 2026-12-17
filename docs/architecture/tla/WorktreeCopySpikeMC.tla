---- MODULE WorktreeCopySpikeMC ----
(* Enumerate independent capability, outside-write and error observations. *)
EXTENDS WorktreeCopySpike
BoundedOutcomes == [supported : BOOLEAN, outside : BOOLEAN, error : BOOLEAN, complete : BOOLEAN]
====
