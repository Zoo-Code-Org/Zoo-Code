---- MODULE ToolResultPresence ----
\* Source: the persisted ApiMessage history replayed by Task.resumeTaskFromHistory.
\* A crash or reload between Task.addToApiConversationHistory saves of the
\* assistant turn and the user turn leaves tool_use ids without results, and
\* the shape replays on every later request.
\* Sink: Task.buildCleanConversationHistory (default path) sends the following
\* user turn verbatim; the OpenAI-compatible conversion then emits plain user
\* content ahead of the tool results, and the Anthropic contract is violated.
\* Failure: a request can leave a tool_use id of an assistant turn without any
\* tool_result block in the next user turn, which the upstream rejects with
\* HTTP 400 on every later request.
\* Invariant: PresenceCovered. Opposite: every sent tool_use id keeps a result.
\* Invariant: RepairNoDrop. Opposite: the repair drops a block the turn held.
\* Modeled: one assistant turn with MaxIds tool ids, the subset of ids whose
\* results reached the following user turn, and one optional other block.
\* Not modeled: block order inside a turn (PR #2886 ToolResultOrder), save and
\* retry retention (ToolResultRetry), condense boundaries, string-content turns,
\* id repair (validateAndFixToolResultIds owns that), and older assistant turns.
\* Expected: base (Repair) passes; Verbatim fails PresenceCovered; a drop-style
\* repair (Drop) fails RepairNoDrop while PresenceCovered holds.
\* TLC (check.sh ToolResultPresence, tla2tools 1.7.4, Temurin 21): base passes
\* with 16 distinct states; Verbatim fails PresenceCovered after 9 states;
\* Drop fails RepairNoDrop after 10 states. Counts reproduced on a second run.
\* Replay: the Verbatim counterexample is the issue 2362 trace; the code sink
\* is Task.buildCleanConversationHistory, wired through ensureToolResultCoverage.
\* Tests: 3 sink tests in Task.spec.ts fail on the unfixed tree (RED), pass
\* fixed; the verbatim-sink sabotage fails those 3 and the drop-helper sabotage
\* fails 6 of 15 helper tests; identity and reasoning guards pass throughout.
\* CR dry run (glm-5.4, pre-push): Drop.cfg now lists PresenceCovered so the
\* "holds under Drop" claim is machine-checked; the run still violates only
\* RepairNoDrop. The wire test narrows instead of a double cast.
\* Findings: none yet. Ratchet: 0 covered, 1 added, 0 gap.

EXTENDS Naturals, FiniteSets

CONSTANTS Mode, MaxIds

Ids == 1..MaxIds

VARIABLES
    present,  \* ids whose tool_result block sits in the following user turn
    others,   \* count of non-result blocks in that turn (0..1)
    sent,     \* the result coverage the sink sends to the API
    done

vars == <<present, others, sent, done>>

Sink(p, o) ==
    CASE Mode = "Repair"   -> [results |-> Ids, others |-> o]
        [] Mode = "Verbatim" -> [results |-> p, others |-> o]
        [] Mode = "Drop"     -> [results |-> Ids, others |-> 0]

Init ==
    /\ present \in SUBSET Ids
    /\ others \in {0, 1}
    /\ sent = [results |-> {}, others |-> 0]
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
    /\ done \in BOOLEAN

\* Every tool_use id of the assistant turn has a result in the sent user turn.
PresenceCovered == ~done \/ sent.results = Ids

\* The sink keeps the turn's own blocks: other blocks survive and held results
\* survive.
RepairNoDrop == ~done \/ (sent.others = others /\ present \subseteq sent.results)

====
