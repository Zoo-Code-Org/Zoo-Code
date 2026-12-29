(* Task.saveClineMessages queue fault injection. See TranscriptWrites
for invariants, failure variants, cost and findings. *)
---------------- MODULE TranscriptWritesMC ----------------
EXTENDS TranscriptWrites, Naturals
CONSTANTS Ordered, CheckOwner, Recover

MCFinish(i, failed) ==
    /\ Eligible(i)
    /\ Ordered => PredecessorsDone(i)
    /\ Recover \/ rejected = {}
    /\ Settle(i, failed, CheckOwner /\ LostOwner(i))

MCNext == Rewind \/ \E i \in 1..3, failed \in BOOLEAN : MCFinish(i, failed)
===========================================================
