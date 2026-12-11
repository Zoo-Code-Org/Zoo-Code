---- MODULE ToolResultOrder ----
\* Models Task.buildCleanConversationHistory (src/core/task/Task.ts, the default
\* path for regular user messages) over the raw user-turn content it consumes:
\* content assembled by pushToolResultToUserContent, plus content replayed from
\* a persisted history or concatenated by mergeConsecutiveApiMessages, which
\* can carry any block order.
\* Source: block pushes and history load/merge (raw sequence, any interleaving).
\* Sink: buildCleanConversationHistory sends the user message content verbatim.
\* Failure (issue 1259): a user message answers tool_use blocks with a
\* non-tool_result block before or between its tool_result blocks. The
\* Anthropic API rejects it ("tool_use ids were found without tool_result
\* blocks immediately after") and a resumed task hits the same rejection on
\* every request.
\* Invariants: ResultsFirst - in the sent content every tool_result precedes
\* every other block. NoBlockLost - the sink preserves every block (a repair
\* must reorder, not drop).
\* Expected before the run: Verbatim (pre-fix sink) fails ResultsFirst on any
\* raw interleaving where a non-result block precedes a result; a drop repair
\* fails NoBlockLost. Hoist (the fix, stable partition) passes both.
\* Results: base (Hoist=On) passes with 35 distinct states; Verbatim fails
\* with ResultsFirst after 9 explored states; Dropped fails with NoBlockLost
\* after 4 explored states. Counts from check.sh, reproduced identically on a
\* second run.
\* Model note: TLC's Append adds an ELEMENT, so the sink concatenates with \o
\* (an Append of the two filtered sequences built a sequence of sequences).
\* Replay: Task.spec.ts buildCleanConversationHistory user-message order test
\* and hoistToolResultsToFront.spec.ts interleaving properties. Both fail on
\* the verbatim (pre-fix) sink.
\* Out of scope: missing or duplicate tool_results (ToolResultRetry), block
\* payload shapes, non-Anthropic protocols, persistence formats.
\* Cost: three TLC configs together take under 10 seconds.
\* Ratchet: 0 covered, 2 added (this first version; PR for issue 1259), 0 gap.

EXTENDS Naturals, Sequences, FiniteSets

VARIABLE raw   \* the user-turn content before the sink runs

CONSTANTS Hoist   \* "On" = stable partition (fix). "Off" = verbatim (pre-fix). "Drop" = bad repair.

Slots == {1, 2}

R(s) == [kind |-> "result", slot |-> s]
O == [kind |-> "other", slot |-> 0]

Block == {R(1), R(2), O}

\* raw admits every bounded interleaving a user turn can carry: each tool_use
\* slot answers at most once (duplicate results are ToolResultRetry's failure),
\* at most two other blocks (feedback image, user text or environment details).
SlotUsed(seq, s) == \E i \in 1..Len(seq) : seq[i] = R(s)

OtherCount(seq) == Cardinality({i \in 1..Len(seq) : seq[i] = O})

TypeOK ==
    /\ raw \in Seq(Block)
    /\ Len(raw) <= 4
    /\ \A s \in Slots : Cardinality({i \in 1..Len(raw) : raw[i] = R(s)}) <= 1
    /\ OtherCount(raw) <= 2

Init == raw = <<>>

\* A tool_result arrives for an unanswered slot before the next request.
PushResult(s) ==
    /\ ~SlotUsed(raw, s)
    /\ Len(raw) < 4
    /\ raw' = Append(raw, R(s))

\* Any other block (image, text) arrives before the next request.
PushOther ==
    /\ OtherCount(raw) < 2
    /\ Len(raw) < 4
    /\ raw' = Append(raw, O)

Next == PushResult(1) \/ PushResult(2) \/ PushOther \/ UNCHANGED raw

Spec == Init /\ [][Next]_raw

\* The request sink. On: stable partition, results keep their tool_use order.
\* Off: the pre-fix sink sends the raw content verbatim. Drop: a repair that
\* silently discards other blocks.
Sink(seq) ==
    IF Hoist = "On" THEN
        SelectSeq(seq, LAMBDA b: b.kind = "result")
            \o SelectSeq(seq, LAMBDA b: b.kind = "other")
    ELSE IF Hoist = "Drop" THEN
        SelectSeq(seq, LAMBDA b: b.kind = "result")
    ELSE
        seq

\* Safety 1: sent content opens with every tool_result (no other block
\* precedes or splits them) - the API contract the 400 error enforces.
ResultsFirst ==
    \A i \in 1..Len(Sink(raw)) :
        Sink(raw)[i].kind = "other" =>
            \A j \in i + 1..Len(Sink(raw)) : Sink(raw)[j].kind # "result"

\* Safety 2: the sink reorders, it never drops.
NoBlockLost == Len(Sink(raw)) = Len(raw)

====
