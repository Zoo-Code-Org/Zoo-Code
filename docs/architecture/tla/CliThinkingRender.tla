---- MODULE CliThinkingRender ----
\* Models the CLI thinking-block transcript path. Source: handleSayMessage
\* (apps/cli/src/ui/hooks/useMessageHandlers.ts). Sink: the thinking case of
\* ChatHistoryItem (apps/cli/src/ui/components/ChatHistoryItem.tsx).
\* Source events: streaming reasoning rows arrive with partial = TRUE. Task.ts
\* then sends one completion event with partial = FALSE for the same row id.
\* Failure 1: a completed thinking row prints its full raw content and floods
\* the terminal; the reasoningBlockCollapsed behavior never applies (issue 2823).
\* Failure 2: the seen-id guard drops the completion event of a seen row, so a
\* live-streamed row never leaves the raw streaming view.
\* Invariants: CompletedThinkingCollapsed, StreamingViewVisible, FinalizeLands.
\* Variants are in CliThinkingRenderMC.tla. RenderRaw is the old component
\* (raw view for every row). RenderCollapseAll collapses streaming rows too.
\* GuardDropsTrue is the old guard (drops the completion of a seen row).
\* Model: only the row flag, the seen flags and the render class. The content
\* is not modeled: the collapsed line carries only a count, so the class split
\* is enough. The parser and the store debounce are oracles.
\* Expect: the base cfg holds. RenderRaw fails CompletedThinkingCollapsed at a
\* final arrival. RenderCollapseAll fails StreamingViewVisible at a stream
\* chunk. DroppedFinal fails FinalizeLands at a completion of a seen row.
\* Result: the base cfg holds in 3 states. RenderRaw fails in 3 states,
\* CollapseAll fails in 2 states and DroppedFinal fails in 4 states. Each
\* variant fails only its named invariant. A first draft let StreamFresh
\* leave the row unseen, which made DroppedFinal pass vacuously; the trace
\* needs the id seen before the completion arrives.
\* Cost: TLC runs in under 5 seconds in each cfg. Agent time is not measured.
\* Replay: render a completed row (partial false) in ChatHistoryItem and the
\* full raw text prints; send a completion event for a streamed row id and the
\* handler drops it, so the live row keeps the raw view.
\* Tests: ChatHistoryItem.test.tsx collapses completed rows and keeps the
\* streaming view; the useMessageHandlers harness test proves a completion
\* event of a seen reasoning id updates the stored row to partial = FALSE.

EXTENDS Naturals

CONSTANTS RenderMode,   \* "fixed", "raw" or "collapseall": the component behavior
          GuardDrops    \* TRUE: the guard drops the completion of a seen row

VARIABLES partial,    \* the stored row is streaming
          seen,       \* the row id was already seen by the handler
          finalSeen,  \* a completion event arrived (recorded before the guard)
          out         \* render class: "none", "rawview" or "collapsed"

Vars == <<partial, seen, finalSeen, out>>

\* The component picks a view from the partial flag only.
RenderOf(p) == IF RenderMode = "collapseall" THEN "collapsed"
               ELSE IF RenderMode = "raw" THEN "rawview"
               ELSE IF p THEN "rawview"
               ELSE "collapsed"

TypeOK == /\ partial \in BOOLEAN
          /\ seen \in BOOLEAN
          /\ finalSeen \in BOOLEAN
          /\ out \in {"none", "rawview", "collapsed"}

Init == /\ partial = FALSE
        /\ seen = FALSE
        /\ finalSeen = FALSE
        /\ out = "none"

\* A streaming chunk of a new block. The handler records the id, so the row
\* is seen after it. The row shows the raw streaming view.
StreamFresh == /\ seen' = TRUE
               /\ finalSeen' = FALSE
               /\ partial' = TRUE
               /\ out' = RenderOf(TRUE)

\* A follow-up chunk of the seen row id. It is possible only before the
\* completion event, because the stream has ended after that event.
StreamSeen == /\ seen = TRUE
              /\ finalSeen = FALSE
              /\ seen' = TRUE
              /\ finalSeen' = FALSE
              /\ partial' = TRUE
              /\ out' = RenderOf(TRUE)

\* The completion event. The event is recorded first; the old guard then
\* drops it when the row id was seen. The fixed code applies it.
FinalArrive == /\ finalSeen' = TRUE
               /\ IF seen /\ GuardDrops
                  THEN /\ partial' = partial
                       /\ out' = out
                       /\ seen' = seen
                  ELSE /\ partial' = FALSE
                       /\ out' = RenderOf(FALSE)
                       /\ seen' = TRUE

Next == StreamFresh \/ StreamSeen \/ FinalArrive

Spec == Init /\ [][Next]_Vars

\* Safety: a completed row never prints the raw streaming view.
CompletedThinkingCollapsed == (partial = FALSE) => (out # "rawview")

\* Safety: a streaming row keeps the raw view, never the collapsed line.
StreamingViewVisible == (partial = TRUE) => (out = "rawview")

\* Safety: a completion event never leaves the row in the raw streaming view.
FinalizeLands == ~(finalSeen /\ partial /\ out = "rawview")

====
