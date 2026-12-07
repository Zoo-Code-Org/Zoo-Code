---- MODULE ToolResultPresence ----
\* Source: the persisted ApiMessage history replayed by Task.resumeTaskFromHistory.
\* A crash or reload between Task.addToApiConversationHistory saves of the
\* assistant turn and the user turn leaves tool_use ids without results, and
\* the shape replays on every later request.
\* Sink: Task.buildCleanConversationHistory (default path) repairs the shape
\* through ensureToolResultCoverage before any handler sees it; the Anthropic
\* contract keeps every tool_result block first and contiguous.
\* Failure: a request can leave a tool_use id of an assistant turn without any
\* tool_result block in the next user turn, which the upstream rejects with
\* HTTP 400 on every later request.
\* Invariant: PresenceCovered. Opposite: every sent tool_use id keeps a result.
\* Invariant: RepairNoDrop. Opposite: the repair drops a block the turn held.
\* Invariant: RepairedResultsFirst. Opposite: a repair places a tool_result
\* block after a non-result block in the sent turn (PR 2888 round 1).
\* Invariant: InjectedMarked. Opposite: an injected interruption result reaches
\* the API unmarked, so the model reads an interrupted call as successful
\* (PR 2888 round 1).
\* Modeled: one assistant turn with MaxIds tool ids, the subset of ids whose
\* results reached the following user turn, one optional other block, and the
\* repaired turn's results-first placement and failure marking.
\* Not modeled: general block order inside a turn (PR #2886 ToolResultOrder
\* owns it; only the repaired-turn results-first axis is modeled here), save
\* and retry retention (ToolResultRetry), condense boundaries, string-content
\* turns, id repair (validateAndFixToolResultIds owns that), and older turns.
\* Expected: base (Repair) passes; Verbatim fails PresenceCovered; a drop-style
\* repair (Drop) fails RepairNoDrop while PresenceCovered holds; a
\* keep-original-order repair (After) fails RepairedResultsFirst; an unmarked
\* repair (Unmarked) fails InjectedMarked.
\* TLC (check.sh ToolResultPresence, tla2tools 1.7.4, Temurin 21): base passes
\* with 16 distinct states; Verbatim fails PresenceCovered after 9 states;
\* Drop fails RepairNoDrop after 10 states; After fails RepairedResultsFirst
\* after 9 states; Unmarked fails InjectedMarked after 9 states.
\* Replay: the Verbatim counterexample is the issue 2362 trace; the code sink
\* is Task.buildCleanConversationHistory, wired through ensureToolResultCoverage.
\* Tests (round 1): 3 sink tests in Task.spec.ts fail on the unfixed tree
\* (RED), pass fixed; the verbatim-sink sabotage fails those 3 and the
\* drop-helper sabotage fails 6 of the then-15 helper tests; identity and
\* reasoning guards pass throughout.
\* Round 2 (PR 2888 CR): 12 of 19 helper tests fail RED on the pre-fix tree
\* (order and is_error pins), pass fixed.
\* CR dry run (glm-5.4, pre-push): Drop.cfg now lists PresenceCovered so the
\* "holds under Drop" claim is machine-checked; the run still violates only
\* RepairNoDrop. The wire test narrows instead of a double cast.
\* Findings: PR 2888 round 1 - results-first repair order, injected results
\* marked as errors, mixed-content property pin: all added.
\* Ratchet: 0 covered, 4 added, 0 gap.

EXTENDS Naturals, FiniteSets

CONSTANTS Mode, MaxIds

Ids == 1..MaxIds

VARIABLES
    present,  \* ids whose tool_result block sits in the following user turn
    others,   \* count of non-result blocks in that turn (0..1)
    sent,     \* the result coverage the sink sends to the API
    done

vars == <<present, others, sent, done>>

\* A repair fires when the turn lost at least one result. The repaired turn
\* places every result ahead of every non-result block and marks injected
\* results as errors. After models the legacy prepend-only order; Unmarked
\* models the omission of the failure marker.
Sink(p, o) ==
    CASE Mode = "Repair"   -> [results |-> Ids, others |-> o, front |-> TRUE, marked |-> TRUE]
        [] Mode = "Verbatim" -> [results |-> p, others |-> o, front |-> TRUE, marked |-> TRUE]
        [] Mode = "Drop"     -> [results |-> Ids, others |-> 0, front |-> TRUE, marked |-> TRUE]
        [] Mode = "After"    -> [results |-> Ids, others |-> o, front |-> FALSE, marked |-> TRUE]
        [] Mode = "Unmarked" -> [results |-> Ids, others |-> o, front |-> TRUE, marked |-> FALSE]

Init ==
    /\ present \in SUBSET Ids
    /\ others \in {0, 1}
    /\ sent = [results |-> {}, others |-> 0, front |-> FALSE, marked |-> FALSE]
    /\ done = FALSE

Send ==
    /\ ~done
    /\ sent' = Sink(present, others)
    /\ done' = TRUE
    /\ UNCHANGED <<present, others>>

Next == Send

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ present \in SUBSET Ids
    /\ others \in {0, 1}
    /\ sent.results \in SUBSET Ids
    /\ sent.others \in 0..1
    /\ sent.front \in BOOLEAN
    /\ sent.marked \in BOOLEAN
    /\ done \in BOOLEAN

\* Every tool_use id of the assistant turn has a result in the sent user turn.
PresenceCovered == ~done \/ sent.results = Ids

\* The sink keeps the turn's own blocks: other blocks survive and held results
\* survive.
RepairNoDrop == ~done \/ (sent.others = others /\ present \subseteq sent.results)

\* A fired repair places every result ahead of every non-result block. Turns
\* without missing ids are untouched, so the claim binds only fired repairs.
RepairedResultsFirst == ~done \/ (sent.results = present) \/ sent.front

\* A fired repair marks every injected result as an error.
InjectedMarked == ~done \/ (sent.results = present) \/ sent.marked

====
