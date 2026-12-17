(* CostPersistence - the cost accumulator survives a checkpoint restore. *)
(*
 * Functions modeled (code anchors, not line numbers):
 *   - NewRequest  : Task streams an api_req_started message with a cost.
 *     Source: src/core/task/Task.ts (api_req_started say with cost field).
 *   - Restore     : checkpointRestore in "restore" mode rewinds the history
 *     to a checkpoint and writes one api_req_deleted record that carries
 *     the cost of the rewound requests. The rewind and the record persist in
 *     one write that does not use the abort-latched say() (PR #2861).
 *     Source: src/core/checkpoints/index.ts (checkpointRestore).
 *   - EditTruncate: a later rewind (delete / edit / pending edit) slices the
 *     tail and keeps the api_req_deleted records in it (PR #2861).
 *     Source: src/core/message-manager/index.ts (truncateClineMessages);
 *     src/core/webview/ClineProvider.ts (pending edit slice).
 *   - Transform   : Task.combineMessages prepares the removed slice for the
 *     reader (combineApiRequests(combineCommandSequences(messages))).
 *     Source: src/core/task/Task.ts (combineMessages); an oracle, the
 *     model only chooses whether it keeps every record.
 *   - Accounted   : the metrics reader sums cost over the message list.
 *     Sink: src/core/task-persistence/taskMetadata.ts (taskMetadata) and
 *     packages/core/src/message-utils/consolidateTokenUsage.ts
 *     (consolidateTokenUsage).
 *
 * Failure: a checkpoint restore lowers the accumulated conversation cost,
 * so the user's usage accounting drops to the kept-request total mid-session.
 *
 * Invariants (one per failure):
 *   - CostNeverDecreases : a restore must not lower the accounted cost. The
 *     reader before PR #2861 ignored api_req_deleted; DeletedCost <- NoRecord
 *     models that reader below.
 *   - CostNotOverCounted : the accounted cost never exceeds the cost of the
 *     requests ever added, so a restore cannot count a request both in its
 *     own record and as a kept message.
 *   - RecordNeverDrops : an api_req_deleted cost record stays after a later
 *     edit or delete rewind, so the carried cost is not lost (PR #2861
 *     thread 4921719241).
 *
 * Sabotage variants (operator or constant overrides in this module):
 *   - CostPersistence.NoRecord.cfg      : DeletedCost <- NoRecord, fails
 *     CostNeverDecreases (the pre-PR reader).
 *   - CostPersistence.DoubleCount.cfg   : Truncate <- KeepRemoved, fails
 *     CostNotOverCounted (adds the record but keeps the rewound requests).
 *   - CostPersistence.LossyTransform.cfg: Transform <- DropLast, fails
 *     CostNeverDecreases (a transform drops a rewound request; PR #2861
 *     review r4808008555).
 *   - CostPersistence.AbortedSay.cfg    : RecordAfterRewind = TRUE, fails
 *     CostNeverDecreases. The rewind write lands, but the record rides a
 *     second write that stops (abort-latched say, or a crash between two
 *     saves; threads 4921719183 and 4921719233).
 *   - CostPersistence.FailedWrite.cfg   : FailedWrite = TRUE, fails
 *     CostNotOverCounted. The rewind write fails, and a later merge save
 *     keeps the removed requests next to the record (thread 4921719211).
 *   - CostPersistence.EditDrop.cfg      : EditKeepsRecords = FALSE, fails
 *     RecordNeverDrops. A later slice drops the carried record (threads
 *     4921719194 and 4921719241).
 *
 * Not modeled: a plain delete or edit that removes live requests lowers the
 * accounted cost (pre-existing, outside this fix), so EditTruncate runs only
 * on tails that hold carried records alone. The stale-instance or
 * second-view merge double count (thread 4921719250) needs instance
 * generations and is a recorded gap.
 *
 * Cost: base cfg reached 121 distinct states in 2 s (2026-12-17, TLC
 * 2026.12.11); the sabotage runs fail at 12, 14, 46, 14, 14 and 12 states.
 * Findings: null on the fixed model - all invariants hold; the model found
 * no failure mode beyond the sabotage forms.
 * Ratchet (PR #2861 review rounds 1-3): covered 1, added 8, gap 7.
 *   round 1 (covered 0, added 1, gap 1):
 *   - added : Transform oracle + LossyTransform sabotage (thread
 *     r4808008555). A dropped record in the transform lost its cost and no
 *     test saw it; the model now names that operator.
 *   - gap   : a deleted record with a missing or nonnumeric cost (thread
 *     r4808008548). Record fixes cost: Nat, so the value exists only at the
 *     JSON parser boundary (an oracle per policy).
 *   round 2 (covered 1, added 7, gap 5):
 *   - added : RecordAfterRewind + AbortedSay cfg (threads 4921719183,
 *     4921719222, 4921719233); FailedWrite + cfg (threads 4921719211,
 *     4921719222); EditTruncate, RecordNeverDrops, EditDrop cfg (threads
 *     4921719194, 4921719222, 4921719241); header and no-op UNCHANGED fix
 *     (thread 4921719277).
 *   - covered : chained restore with an earlier record in the rewound tail
 *     (thread 4921719263). Restore keeps the earlier record and folds only
 *     the removed requests.
 *   - gap : test-double fidelity (thread 4921719205), the combineMessages
 *     body copy (thread 4921719284), the JSDoc text (thread 4921719271),
 *     the PR text (thread 4921719292), and the stale-instance merge double
 *     count (thread 4921719250). Each is a test or text defect, or needs
 *     instance generations, and has no model value.
 *   round 3 (covered 0, added 0, gap 1):
 *   - gap   : the failed-write rollback heals the api history store too
 *     (cr-dry-run round-3 finding); the model tracks one store, so the
 *     cross-store consistency is pinned by a unit test, not an invariant.
 *)
----------------------------- MODULE CostPersistence -----------------------------
EXTENDS Naturals, Sequences

CONSTANT DeletedCost(_)     (* how a restore records the removed cost *)
CONSTANT Truncate(_, _)     (* how a restore removes the rewound slice *)
CONSTANT Transform(_)      (* how the removed slice reaches the reader *)
CONSTANT RecordAfterRewind (* TRUE: the record rides a second write that can stop *)
CONSTANT FailedWrite       (* TRUE: the rewind write fails and a merge keeps the requests *)
CONSTANT EditKeepsRecords  (* TRUE: a later rewind keeps carried records *)

MaxLen == 3                 (* longest request history explored *)
MaxTotal == 8               (* cap on the spend the model adds; folded deleted costs stay within it *)
Costs == {1, 2}             (* request cost values *)
Record == [kind: {"req", "deleted"}, cost: Nat]  (* folded deleted costs are unbounded, so the domain is Nat *)

RECURSIVE Sum(_)
Sum(seq) == IF Len(seq) = 0 THEN 0 ELSE Head(seq).cost + Sum(SubSeq(seq, 2, Len(seq)))

MaxOf(a, b) == IF a > b THEN a ELSE b

ReqOnly(seq) == SelectSeq(seq, LAMBDA r: r.kind = "req")
KeptRecords(seq) == SelectSeq(seq, LAMBDA r: r.kind = "deleted")

(* The metrics reader: cost of live requests plus carried-forward records. *)
Accounted(msgs) == Sum(msgs)

Recorded(msgs) == Sum(KeptRecords(msgs))

VARIABLES
    \* the cost-bearing message history
    msgs,
    \* the accounted cost before the most recent action
    prevCost,
    \* the total cost of every request ever added
    totalAdded,
    \* the largest carried-record total reached so far
    recordFloor

TypeOK ==
    /\ Len(msgs) <= MaxLen
    /\ \A r \in 1..Len(msgs) : msgs[r] \in Record
    /\ prevCost >= 0
    /\ totalAdded >= 0
    /\ recordFloor >= 0

CostNeverDecreases == prevCost <= Accounted(msgs)

CostNotOverCounted == Accounted(msgs) <= totalAdded

RecordNeverDrops == Recorded(msgs) >= recordFloor

Init ==
    /\ msgs = <<>>
    /\ prevCost = 0
    /\ totalAdded = 0
    /\ recordFloor = 0

NewRequest(c) ==
    /\ Len(msgs) < MaxLen
    /\ totalAdded + c <= MaxTotal
    /\ msgs' = Append(msgs, [kind |-> "req", cost |-> c])
    /\ totalAdded' = totalAdded + c
    /\ prevCost' = Accounted(msgs)
    /\ recordFloor' = MaxOf(recordFloor, Recorded(msgs'))

Restore(i) ==
    /\ i \in 1 .. Len(msgs)
    /\ msgs[i].kind = "req"
    /\ LET removed == SubSeq(msgs, i + 1, Len(msgs))
           kept == KeptRecords(removed)
           rec == IF RecordAfterRewind THEN <<>> ELSE DeletedCost(Transform(ReqOnly(removed)))
           base == IF FailedWrite THEN msgs ELSE Truncate(msgs, i) \o kept
       IN msgs' = base \o rec
    /\ Len(msgs') <= MaxLen
    /\ prevCost' = Accounted(msgs)
    /\ totalAdded' = totalAdded
    /\ recordFloor' = MaxOf(recordFloor, Recorded(msgs'))

(* A later delete or edit: the tail holds carried records alone. *)
EditTruncate(i) ==
    /\ i \in 1 .. Len(msgs)
    /\ \A j \in i + 1 .. Len(msgs) : msgs[j].kind = "deleted"
    /\ msgs' = SubSeq(msgs, 1, i)
        \o (IF EditKeepsRecords THEN KeptRecords(SubSeq(msgs, i + 1, Len(msgs))) ELSE <<>>)
    /\ prevCost' = Accounted(msgs)
    /\ totalAdded' = totalAdded
    /\ recordFloor' = MaxOf(recordFloor, Recorded(msgs'))

Next ==
    \/ \E c \in Costs : NewRequest(c)
    \/ \E i \in 1 .. Len(msgs) : Restore(i)
    \/ \E i \in 1 .. Len(msgs) : EditTruncate(i)

Spec == Init /\ [][Next]_<<msgs, prevCost, totalAdded, recordFloor>>

(* Fixed operators: a restore truncates and appends the deleted-cost record. *)
FixedDeletedCost(removed) == <<[kind |-> "deleted", cost |-> Sum(removed)]>>
FixedTruncate(m, i) == SubSeq(m, 1, i)

(* Fixed transform: the production combiner keeps every record. *)
IdentityTransform(removed) == removed

(* Sabotage NoRecord: the reader ignores the deleted-cost record. *)
NoRecord(removed) == <<>>

(* Sabotage DoubleCount: the rewound requests stay in the accounted set. *)
KeepRemoved(m, i) == m

(* Sabotage LossyTransform: the transform drops the last rewound request. *)
DropLast(removed) == IF Len(removed) = 0 THEN <<>> ELSE SubSeq(removed, 1, Len(removed) - 1)

=============================================================================
