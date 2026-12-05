(* CostPersistence - the cost accumulator survives a checkpoint restore. *)
(*
 * Functions modeled (code anchors, not line numbers):
 *   - NewRequest  : Task streams an api_req_started message with a cost.
 *     Source: src/core/task/Task.ts (api_req_started say with cost field).
 *   - Restore     : checkpointRestore in "restore" mode rewinds the history
 *     to a checkpoint and appends one api_req_deleted record that carries
 *     the cost of every rewound request.
 *     Source: src/core/checkpoints/index.ts (checkpointRestore).
 *   - Transform   : Task.combineMessages prepares the removed slice for the
 *     reader (combineApiRequests(combineCommandSequences(messages))).
 *     Source: src/core/task/Task.ts (combineMessages); an oracle, the
 *     model only chooses whether it keeps every record.
 *   - Accounted   : the metrics reader sums cost over the message list.
 *     Sink: src/core/task-persistence/taskMetadata.ts (taskMetadata) and
 *     packages/core/src/message-utils/consolidateTokenUsage.ts
 *     (consolidateTokenUsage).
 *
 * Failure: checkpoint restore resets the accumulated conversation cost, so
 * the user's usage accounting silently returns to zero mid-session.
 *
 * Invariants (one per failure):
 *   - CostNeverDecreases : a restore must not lower the accounted cost.
 *     Counts the deleted-cost record, so the current reader (which ignores
 *     api_req_deleted) is the NoRecord sabotage below.
 *   - CostNotOverCounted : the accounted cost never exceeds the cost of the
 *     requests ever added, so a restore cannot count a request both in its
 *     own record and as a kept message.
 *
 * Sabotage variants (operator overrides in this module):
 *   - CostPersistence.NoRecord.cfg      : DeletedCost <- NoRecord, fails
 *     CostNeverDecreases (the shipped-reader behavior).
 *   - CostPersistence.DoubleCount.cfg   : Truncate <- KeepRemoved, fails
 *     CostNotOverCounted (a wrong fix that adds the record but keeps the
 *     rewound requests).
 *   - CostPersistence.LossyTransform.cfg : Transform <- DropLast, fails
 *     CostNeverDecreases (a transform that drops a rewound request before
 *     the reader sees it; PR #2861 thread r4808008555).
 *
 * Cost: base cfg reached 76 distinct states in 1 s (2026-12-05, TLC 1.7.4);
 * each of the three sabotage runs fails at 10 distinct states.
 * Findings: null on the fixed model - both invariants hold; the model found
 * no third failure mode beyond the two sabotage forms.
 * Ratchet (PR #2861 review round 1): covered 0, added 1, gap 1.
 *   - added : Transform oracle + LossyTransform sabotage (thread
 *     r4808008555). A dropped record in the transform lost its cost and
 *     no test saw it; the model now names that operator.
 *   - gap   : a deleted record with a missing or nonnumeric cost (thread
 *     r4808008548). Record fixes cost: Nat, so the value exists only at
 *     the JSON parser boundary (an oracle per policy); the JS coercion it
 *     would cause (NaN, string concat) has no model value.
 *)
----------------------------- MODULE CostPersistence -----------------------------
EXTENDS Naturals, Sequences

CONSTANT DeletedCost(_)     (* how a restore records the removed cost *)
CONSTANT Truncate(_, _)     (* how a restore removes the rewound slice *)
CONSTANT Transform(_)      (* how the removed slice reaches the reader *)

MaxLen == 3                 (* longest request history explored *)
MaxTotal == 8               (* cap on the spend the model adds; folded deleted costs stay within it *)
Costs == {1, 2}             (* request cost values *)
Record == [kind: {"req", "deleted"}, cost: Nat]  (* folded deleted costs are unbounded, so the domain is Nat *)

RECURSIVE Sum(_)
Sum(seq) == IF Len(seq) = 0 THEN 0 ELSE Head(seq).cost + Sum(SubSeq(seq, 2, Len(seq)))

(* The metrics reader: cost of live requests plus carried-forward records. *)
Accounted(msgs) == Sum(msgs)

VARIABLES
    \* the cost-bearing message history
    msgs,
    \* the accounted cost before the most recent action
    prevCost,
    \* the total cost of every request ever added
    totalAdded

TypeOK ==
    /\ Len(msgs) <= MaxLen
    /\ \A r \in 1..Len(msgs) : msgs[r] \in Record
    /\ prevCost >= 0
    /\ totalAdded >= 0

CostNeverDecreases == prevCost <= Accounted(msgs)

CostNotOverCounted == Accounted(msgs) <= totalAdded

Init ==
    /\ msgs = <<>>
    /\ prevCost = 0
    /\ totalAdded = 0

NewRequest(c) ==
    /\ Len(msgs) < MaxLen
    /\ totalAdded + c <= MaxTotal
    /\ msgs' = Append(msgs, [kind |-> "req", cost |-> c])
    /\ totalAdded' = totalAdded + c
    /\ prevCost' = Accounted(msgs)
    /\ UNCHANGED <<>>

Restore(i) ==
    /\ i < Len(msgs)  \* a restore that rewinds nothing adds a zero-cost record and cannot move the cost; the model omits it
    /\ msgs' = Truncate(msgs, i) \o DeletedCost(Transform(SubSeq(msgs, i + 1, Len(msgs))))
    /\ prevCost' = Accounted(msgs)
    /\ UNCHANGED <<totalAdded>>

Next ==
    \/ \E c \in Costs : NewRequest(c)
    \/ \E i \in 1 .. Len(msgs) : Restore(i)

Spec == Init /\ [][Next]_<<msgs, prevCost, totalAdded>>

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
DropLast(removed) == SubSeq(removed, 1, Len(removed) - 1)

=============================================================================
