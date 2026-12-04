---- MODULE CliChatDisplay ----
\* Models the CLI chat display list: which stored TUI messages render as
\* chat bubbles (apps/cli/src/ui/App.tsx displayMessages, decided by
\* isRenderableChatMessage in apps/cli/src/ui/utils/chat-display.ts).
\* Source: the chat mapper append of completion_result messages
\* (useMessageHandlers handleSayMessage / handleAskMessage). In YOLO mode
\* the extension auto-answers every completion ask and emits the ask twin
\* with an empty payload (Task.ts "ask(""completion_result"", """")";
\* AttemptCompletionTool emits say|completion_result with "result ?? """
\* on one path), so a completion can append messages with empty raw text.
\* Sink: the display list handed to ChatHistoryItem. An empty settled
\* assistant message renders as the literal "Roo said: ..." bubble; the
\* twin becomes a fabricated "Task Complete" placeholder whose display
\* text is not raw payload, so a filter may not read it.
\* Failure: an auto-answered empty completion message renders as a ghost
\* bubble under the real answer (issue 2819).
\* Invariants: NoGhostAssistantBubble, NoAskTwinBubble, plus the
\* preservation pair AnswerPreserved, StreamingPreserved (ratchet: the
\* exclusion-only version let an always-false filter pass vacuously;
\* CodeRabbit thread on PR 2848).
\* Sabotage cfgs and the one invariant each pins:
\*   NoGhostGuard      -> NoGhostAssistantBubble
\*   NoTwinGuard       -> NoAskTwinBubble
\*   NoAnswerRender    -> AnswerPreserved
\*   NoStreamingRender -> StreamingPreserved
\*   NoRenderAtAll     -> AnswerPreserved AND StreamingPreserved
\* Expectation before the run: the fixed filter keeps the answer and the
\* streaming message, drops the twin and the empty say; each sabotage
\* fails exactly its named invariant(s).
\* Result: base cfg holds in 32 distinct states. Observed violations:
\* NoGhostGuard -> NoGhostAssistantBubble; NoTwinGuard ->
\* NoAskTwinBubble; NoAnswerRender -> AnswerPreserved;
\* NoStreamingRender -> StreamingPreserved; NoRenderAtAll ->
\* StreamingPreserved in its shipped run (TLC halts at the first
\* violated invariant) and AnswerPreserved in a diagnostic run with only
\* AnswerPreserved listed, so both preservation invariants are non-vacuous.
\* Replay: vitest chat-display-flow tests drive the real mapper on the
\* unfixed tree and show the twin placeholder plus the "Roo said: ..."
\* frame (issue 2819, 2026-12-04).
\* Cost: TLC runs in under 1 second.
\* Review: 0 covered, 1 added (CodeRabbit preservation thread, PR 2848),
\* 0 gap.

EXTENDS Naturals, FiniteSets

CONSTANT Renderable(_)   \* the display filter decision, overridden per cfg

Texts == {"", "fixed"}
Roles == {"assistant", "tool"}
Origins == {"answer", "say", "askTwin"}

\* raw is the payload a filter may read; fabricated display text is not raw.
Msg == [role: Roles, raw: Texts, partial: BOOLEAN, origin: Origins]

\* The reachable messages of a YOLO completion: the real answer, the
\* auto-answered empty twin, an empty completion say, a streaming say.
AnswerMsg == [role |-> "assistant", raw |-> "fixed", partial |-> FALSE, origin |-> "answer"]
TwinMsg == [role |-> "tool", raw |-> "", partial |-> FALSE, origin |-> "askTwin"]
EmptySayMsg == [role |-> "assistant", raw |-> "", partial |-> FALSE, origin |-> "say"]
StreamMsg == [role |-> "assistant", raw |-> "", partial |-> TRUE, origin |-> "say"]
ReachableMsgs == {AnswerMsg, TwinMsg, EmptySayMsg, StreamMsg}

VARIABLES transcript, displayed, rendered

TypeOK == /\ transcript \subseteq ReachableMsgs
          /\ displayed \subseteq transcript
          /\ rendered \in BOOLEAN

Init == /\ transcript \in SUBSET ReachableMsgs
        /\ displayed = {}
        /\ rendered = FALSE

Render == /\ displayed' = {m \in transcript : Renderable(m)}
          /\ rendered' = TRUE
          /\ UNCHANGED transcript

Next == Render

Spec == Init /\ [][Render]_<<transcript, displayed, rendered>>

\* No rendered assistant bubble is settled and empty (no "Roo said: ...").
NoGhostAssistantBubble ==
  ~\E m \in displayed :
    /\ m.role = "assistant"
    /\ m.raw = ""
    /\ m.partial = FALSE

\* The auto-answered empty twin contributes no bubble at all.
NoAskTwinBubble == ~\E m \in displayed : m.origin = "askTwin"

\* A rendered state keeps the real answer visible.
AnswerPreserved ==
  rendered = FALSE \/ (AnswerMsg \in transcript => AnswerMsg \in displayed)

\* A rendered state keeps a streaming message visible (it fills in later).
StreamingPreserved ==
  rendered = FALSE \/ (StreamMsg \in transcript => StreamMsg \in displayed)

\* Fixed gate: a message renders when it streams or carries raw text.
FixedRenderable(m) == \/ m.partial
                      \/ m.raw /= ""

\* Sabotage 1: also render a settled empty assistant bubble from a say.
SabotageRenderEmptyAssistant(m) == \/ FixedRenderable(m)
                                   \/ /\ m.role = "assistant"
                                      /\ m.raw = ""
                                      /\ m.partial = FALSE
                                      /\ m.origin /= "askTwin"

\* Sabotage 2: also render the auto-answered empty twin.
SabotageRenderTwin(m) == \/ FixedRenderable(m)
                         \/ m.origin = "askTwin"

\* Sabotage 3: never render the answer.
SabotageDropAnswer(m) == FixedRenderable(m) /\ m.origin /= "answer"

\* Sabotage 4: drop the partial disjunct, so a streaming message hides.
SabotageDropStreaming(m) == m.raw /= ""

\* Sabotage 5: render nothing.
SabotageRenderNothing(m) == FALSE

=============
