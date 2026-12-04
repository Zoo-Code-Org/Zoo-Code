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
\* Invariants: NoGhostAssistantBubble, NoAskTwinBubble.
\* Sabotage: NoGhostGuard fails NoGhostAssistantBubble only;
\* NoTwinGuard fails NoAskTwinBubble only.
\* Expectation before the run: the fixed filter keeps the answer and the
\* streaming message, drops the twin and the empty say; each sabotage
\* fails exactly its named invariant.
\* Result: base cfg holds in 28 distinct states. NoGhostGuard fails
\* NoGhostAssistantBubble. NoTwinGuard fails NoAskTwinBubble.
\* Replay: vitest chat-display-flow tests drive the real mapper on the
\* unfixed tree and show the twin placeholder plus the "Roo said: ..."
\* frame (issue 2819, 2026-12-04).
\* Cost: TLC runs in under 1 second.
\* Review: 0 covered, 0 added, 0 gap.

EXTENDS Naturals, FiniteSets

CONSTANT Renderable(_)   \* the display filter decision, overridden per cfg

Texts == {"", "fixed"}
Roles == {"assistant", "tool"}
Origins == {"answer", "say", "askTwin"}

\* raw is the payload a filter may read; fabricated display text is not raw.
Msg == [role: Roles, raw: Texts, partial: BOOLEAN, origin: Origins]

\* The reachable messages of a YOLO completion: the real answer, the
\* auto-answered empty twin, an empty completion say, a streaming say.
ReachableMsgs == {
  [role |-> "assistant", raw |-> "fixed", partial |-> FALSE, origin |-> "answer"],
  [role |-> "tool", raw |-> "", partial |-> FALSE, origin |-> "askTwin"],
  [role |-> "assistant", raw |-> "", partial |-> FALSE, origin |-> "say"],
  [role |-> "assistant", raw |-> "", partial |-> TRUE, origin |-> "say"]
}

VARIABLES transcript, displayed

TypeOK == /\ transcript \subseteq ReachableMsgs
          /\ displayed \subseteq transcript

Init == /\ transcript \in SUBSET ReachableMsgs
        /\ displayed = {}

Render == /\ displayed' = {m \in transcript : Renderable(m)}
          /\ UNCHANGED transcript

Next == Render

\* No rendered assistant bubble is settled and empty (no "Roo said: ...").
NoGhostAssistantBubble ==
  ~\E m \in displayed :
    /\ m.role = "assistant"
    /\ m.raw = ""
    /\ m.partial = FALSE

\* The auto-answered empty twin contributes no bubble at all.
NoAskTwinBubble == ~\E m \in displayed : m.origin = "askTwin"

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

Spec == Init /\ [][Render]_<<transcript, displayed>>

=============
