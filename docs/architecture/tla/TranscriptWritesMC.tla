(* Fault injection for Task.saveClineMessages. Each variant removes one
guard or prevents a rejected promise from releasing the queue. See
TranscriptWrites for the measured bounds and review history. *)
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
