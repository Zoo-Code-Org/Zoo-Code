(*
Task.saveClineMessages: persist, pendingTranscriptWrite, and history replacement.
Expectation after review: no new defect. A rejected write must release its successor.
No earlier snapshot may overwrite a rewind. A queued write must check ownership.
Scope: one task, two old snapshots and one replacement. No cross-host writes or
metadata. The queue serializes writes; it cannot retract an in-flight disk write.
Cost: TLC 2.19, one worker, 38 states generated, 22 distinct. No new defect.
Review ratchet: added 1 (queue model requested after review), covered 0, gap 0.
TranscriptWrites.cfg passed. NoOrdered and NoCheckOwner violated NoStaleWrite.
NoRecover violated CanAdvance. Task.spec.ts covers failed and replaced saves.
*)
---------------- MODULE TranscriptWrites ----------------
EXTENDS Naturals, FiniteSets
VARIABLES settled, rejected, rewound, disk, stale
vars == <<settled, rejected, rewound, disk, stale>>

Init == /\ settled = {} /\ rejected = {} /\ rewound = FALSE /\ disk = 0 /\ stale = FALSE

Rewind == /\ ~rewound /\ rewound' = TRUE
          /\ UNCHANGED <<settled, rejected, disk, stale>>

Eligible(i) == i \notin settled /\ (i = 3 => rewound)
PredecessorsDone(i) == (1..(i-1)) \subseteq settled
LostOwner(i) == rewound /\ i < 3

Settle(i, failed, skip) ==
    /\ LET obsolete == LostOwner(i)
       IN /\ settled' = settled \cup {i}
          /\ rejected' = IF failed \/ skip THEN rejected \cup {i} ELSE rejected
          /\ disk' = IF failed \/ skip THEN disk ELSE i
          /\ stale' = (stale \/ (~failed /\ ~skip /\ (obsolete \/ i < disk)))
    /\ UNCHANGED rewound

Finish(i, failed) ==
    /\ Eligible(i)
    /\ PredecessorsDone(i)
    /\ Settle(i, failed, LostOwner(i))

Next == Rewind \/ \E i \in 1..3, failed \in BOOLEAN : Finish(i, failed)
Spec == Init /\ [][Next]_vars
NoStaleWrite == ~stale
CanAdvance == settled = 1..3 \/ ENABLED Next
===========================================================
