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
CONSTANT Ordered, CheckOwner, Recover
VARIABLES settled, rejected, rewound, disk, stale
vars == <<settled, rejected, rewound, disk, stale>>

Init == /\ settled = {} /\ rejected = {} /\ rewound = FALSE /\ disk = 0 /\ stale = FALSE

Rewind == /\ ~rewound /\ rewound' = TRUE
          /\ UNCHANGED <<settled, rejected, disk, stale>>

Finish(i, failed) ==
    /\ i \notin settled
    /\ i = 3 => rewound
    /\ Ordered => (1..(i-1)) \subseteq settled
    /\ Recover \/ rejected = {}
    /\ LET obsolete == rewound /\ i < 3
           skip == CheckOwner /\ obsolete
       IN /\ settled' = settled \cup {i}
          /\ rejected' = IF failed \/ skip THEN rejected \cup {i} ELSE rejected
          /\ disk' = IF failed \/ skip THEN disk ELSE i
          /\ stale' = (stale \/ (~failed /\ ~skip /\ (obsolete \/ i < disk)))
    /\ UNCHANGED rewound

Next == Rewind \/ \E i \in 1..3, failed \in BOOLEAN : Finish(i, failed)
Spec == Init /\ [][Next]_vars
NoStaleWrite == ~stale
CanAdvance == settled = 1..3 \/ ENABLED Next
===========================================================
