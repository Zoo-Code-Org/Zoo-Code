---- MODULE CliThinkingRender ----
\* Models the CLI thinking-block transcript path. Source: handleSayMessage
\* (apps/cli/src/ui/hooks/useMessageHandlers.ts). Sink: the thinking case of
\* ChatHistoryItem (apps/cli/src/ui/components/ChatHistoryItem.tsx).
\* Source events: streaming reasoning rows arrive with partial = TRUE. Task.ts
\* then sends one completion event with partial = FALSE for the same row id.
\* State snapshots replay every historical row through the same handler.
\* Failure 1: a completed thinking row prints its full raw content and floods
\* the terminal; the reasoningBlockCollapsed behavior never applies (issue 2823).
\* Failure 2: the seen-id guard drops the completion event of a seen row, so a
\* live-streamed row never leaves the raw streaming view.
\* Failure 3: a replayed non-reasoning final re-adds the stored row and strips
\* its enriched tool fields on upsert (PR 2844 thread on
\* useMessageHandlers.test.tsx: the guard must stay closed for these rows).
\* Failure 4: a completed reasoning row is re-added on every snapshot replay;
\* each re-add copies and republishes the whole message list for a row that
\* cannot change (PR 2844 thread on useMessageHandlers.ts).
\* Failure 5: a task switch or a clear task drops the rows from the store, but
\* a retained finalized mark makes the resumed replay skip, so the resumed
\* transcript never shows the row again (PR 2844 CR round 2 thread on
\* CliThinkingRender.tla; the clear sites are usePickerHandlers.ts and
\* useTaskSubmit.ts).
\* Invariants: CompletedThinkingCollapsed, StreamingViewVisible, FinalizeLands,
\* ToolReplayPreserved, FinalizedReplaySkipped, ResumedFinalRestored.
\* Variants are in CliThinkingRenderMC.tla. RenderRaw is the old component
\* (raw view for every row). RenderCollapseAll collapses streaming rows too.
\* GuardDropsTrue is the old guard (drops the completion of a seen row).
\* ReplayToolTrue accepts every non-reasoning final: the wrong fix for the
\* reasoning exemption (PR 2844 thread 1). ReplayFinalizedTrue re-adds a
\* finalized row: the guard without the finalized-id skip (PR 2844 thread 2).
\* ResetRetainsFinalized keeps the finalized mark across a task reset: the
\* clear calls removed (PR 2844 CR round 2 thread).
\* Model: only the row flag, the seen flags, the tool-row flag, the enriched
\* flag, the replay-add counter and the render class. The content is not
\* modeled: the collapsed line carries only a count, so the class split is
\* enough. The parser and the store debounce are oracles.
\* Expect: the base cfg holds. RenderRaw fails CompletedThinkingCollapsed at a
\* final arrival. RenderCollapseAll fails StreamingViewVisible at a stream
\* chunk. DroppedFinal fails FinalizeLands at a completion of a seen row.
\* ToolReplay fails ToolReplayPreserved at a replayed tool final.
\* ReplayRewrite fails FinalizedReplaySkipped at a replayed completion.
\* ResetRetainsFinalized fails ResumedFinalRestored at a resumed replay.
\* Result: the base cfg holds in 4 states. RenderRaw fails in 3 states,
\* CollapseAll in 2, DroppedFinal in 5, ToolReplay in 5, ReplayRewrite in
\* 5 states and ResetRetainsFinalized in 7 states (TLC stops at the first
\* violation, so the counts differ per variant). Each variant fails only its
\* named invariant. A first draft let
\* StreamFresh leave the row unseen, which made DroppedFinal pass vacuously;
\* the trace needs the id seen before the completion arrives. The re-add
\* branch is capped at one counterexample (replayAdds = 0 premise) so the
\* state space stays finite.
\* Cost: TLC runs in under 5 seconds in each cfg. Agent time is not measured.
\* Replay: render a completed row (partial false) in ChatHistoryItem and the
\* full raw text prints; send a completion event for a streamed row id and the
\* handler drops it, so the live row keeps the raw view. Replay a seen
\* command_output final and the enriched row is not rewritten. Replay a
\* completed reasoning row and the handler republishes nothing.
\* Tests: ChatHistoryItem.test.tsx collapses completed rows and keeps the
\* streaming view; the useMessageHandlers harness proves a completion event of
\* a seen reasoning id updates the stored row to partial = FALSE, a replayed
\* command_output final keeps the enriched row, and a replayed completed
\* reasoning row republishes no state. The ref-lifecycle harness proves a
\* resumed completion re-lands the row after a history-picker task switch and
\* after the clear-task command.
\* Ratchet PR 2844 CR rounds: round 1 added 2 (ToolReplayPreserved for the
\* test-side thread on useMessageHandlers.test.tsx; FinalizedReplaySkipped for
\* the finalized-replay thread on useMessageHandlers.ts). Round 2 added 1
\* (ResumedFinalRestored for the reset thread on CliThinkingRender.tla) and
\* the Reset action. Round 3 added 1: the Reset input rule widened to match
\* the source, which permits a reset while a row streams (thread on
\* CliThinkingRender.tla:208). Covered 0, gap 0.

EXTENDS Naturals

CONSTANTS RenderMode,             \* "fixed", "raw" or "collapseall": the component behavior
          GuardDrops,             \* TRUE: the old guard drops the completion of a seen row
          ReplayTool,             \* TRUE: the guard accepts a replayed non-reasoning final
          ReplayFinalized,        \* TRUE: the guard re-adds a replayed finalized row
          ResetRetainsFinalized   \* TRUE: the clear calls keep the finalized mark

VARIABLES partial,    \* the stored row is streaming
          seen,       \* the row id was already seen by the handler
          finalSeen,  \* a completion event arrived (recorded before the guard)
          finalized,  \* a completion event was applied (the row left the stream view)
          toolRow,    \* the stored row is a non-reasoning tool row
          enriched,   \* the stored tool row kept its enriched command field
          replayAdds, \* addMessage calls a replayed finalized row caused
          out         \* render class: "none", "rawview" or "collapsed"

Vars == <<partial, seen, finalSeen, finalized, toolRow, enriched, replayAdds, out>>

\* The component picks a view from the partial flag only.
RenderOf(p) == IF RenderMode = "collapseall" THEN "collapsed"
               ELSE IF RenderMode = "raw" THEN "rawview"
               ELSE IF p THEN "rawview"
               ELSE "collapsed"

TypeOK == /\ partial \in BOOLEAN
          /\ seen \in BOOLEAN
          /\ finalSeen \in BOOLEAN
          /\ finalized \in BOOLEAN
          /\ toolRow \in BOOLEAN
          /\ enriched \in BOOLEAN
          /\ replayAdds \in Nat
          /\ out \in {"none", "rawview", "collapsed"}

Init == /\ partial = FALSE
        /\ seen = FALSE
        /\ finalSeen = FALSE
        /\ finalized = FALSE
        /\ toolRow = FALSE
        /\ enriched = TRUE
        /\ replayAdds = 0
        /\ out = "none"

\* The row and the counters stay as they are: the event changed nothing.
RowKeep == /\ partial' = partial
           /\ out' = out
           /\ seen' = seen
           /\ finalized' = finalized
           /\ replayAdds' = replayAdds

\* A streaming chunk of a new block. The handler records the id, so the row
\* is seen after it. The row shows the raw streaming view.
StreamFresh == /\ ~toolRow
               /\ seen' = TRUE
               /\ finalSeen' = FALSE
               /\ partial' = TRUE
               /\ finalized' = FALSE
               /\ out' = RenderOf(TRUE)
               /\ UNCHANGED <<toolRow, enriched, replayAdds>>

\* A follow-up chunk of the seen row id. It is possible only before the
\* completion event, because the stream has ended after that event.
StreamSeen == /\ seen
              /\ ~toolRow
              /\ ~finalSeen
              /\ seen' = TRUE
              /\ finalSeen' = FALSE
              /\ partial' = TRUE
              /\ finalized' = FALSE
              /\ out' = RenderOf(TRUE)
              /\ UNCHANGED <<toolRow, enriched, replayAdds>>

\* The completion event. The event is recorded first. The old guard drops it
\* when the row id was seen; the fixed code applies it. A replay of an
\* already finalized row is a skip in the fixed code, and a re-add in the
\* ReplayFinalized sabotage (at most one counterexample, so states stay finite).
FinalArrive ==
   /\ ~toolRow
   /\ finalSeen' = TRUE
   /\ IF seen /\ GuardDrops
      THEN RowKeep
      ELSE IF finalized /\ ReplayFinalized /\ replayAdds = 0
           THEN /\ partial' = partial
                /\ out' = out
                /\ seen' = seen
                /\ finalized' = finalized
                /\ replayAdds' = replayAdds + 1
           ELSE IF finalized
                THEN RowKeep
                ELSE /\ partial' = FALSE
                     /\ out' = RenderOf(FALSE)
                     /\ seen' = TRUE
                     /\ finalized' = TRUE
                     /\ replayAdds' = replayAdds
   /\ UNCHANGED <<toolRow, enriched>>

\* A non-reasoning final of a fresh id lands. The store enriches tool rows,
\* so the stored row keeps the enriched fields after it.
ToolArrive == /\ ~toolRow
              /\ ~seen
              /\ ~finalSeen
              /\ seen' = TRUE
              /\ partial' = FALSE
              /\ out' = RenderOf(FALSE)
              /\ toolRow' = TRUE
              /\ enriched' = TRUE
              /\ finalized' = FALSE
              /\ UNCHANGED <<finalSeen, replayAdds>>

\* A replayed non-reasoning final of a seen tool row. The fixed guard drops
\* it, so the stored row keeps the full enriched fields. The ReplayTool
\* sabotage accepts every final: the upsert strips the enriched fields.
ToolReplay == /\ seen
              /\ toolRow
              /\ partial = FALSE
              /\ IF ReplayTool
                 THEN /\ enriched' = FALSE
                      /\ toolRow' = toolRow
                      /\ partial' = partial
                      /\ out' = out
                      /\ seen' = seen
                      /\ finalSeen' = finalSeen
                      /\ finalized' = finalized
                      /\ replayAdds' = replayAdds
                 ELSE /\ enriched' = enriched
                      /\ toolRow' = toolRow
                      /\ partial' = partial
                      /\ out' = out
                      /\ seen' = seen
                      /\ finalSeen' = finalSeen
                      /\ finalized' = finalized
                      /\ replayAdds' = replayAdds

\* A task switch or a clear task. The store drops the rows, so nothing
\* renders. The two ref sets clear at the clear sites, so a resumed
\* completion of an old id must land again. The source has no streaming
\* guard on this path, so a reset can also land while a row streams
\* (PR 2844 CR review thread on CliThinkingRender.tla:208).
Reset ==
   /\ partial' = FALSE
   /\ out' = "none"
   /\ finalSeen' = FALSE
   /\ toolRow' = FALSE
   /\ enriched' = TRUE
   /\ replayAdds' = replayAdds
   /\ IF ResetRetainsFinalized
      THEN /\ seen' = seen
           /\ finalized' = finalized
      ELSE /\ seen' = FALSE
           /\ finalized' = FALSE

Next == StreamFresh \/ StreamSeen \/ FinalArrive \/ ToolArrive \/ ToolReplay \/ Reset

Spec == Init /\ [][Next]_Vars

\* Safety: a completed row never prints the raw streaming view.
CompletedThinkingCollapsed == (partial = FALSE) => (out # "rawview")

\* Safety: a streaming row keeps the raw view, never the collapsed line.
StreamingViewVisible == (partial = TRUE) => (out = "rawview")

\* Safety: a completion event never leaves the row in the raw streaming view.
FinalizeLands == ~(finalSeen /\ partial /\ out = "rawview")

\* Safety: a stored tool row never loses its enriched fields to a replay
\* (PR 2844 thread on useMessageHandlers.test.tsx).
ToolReplayPreserved == ~(toolRow /\ ~enriched)

\* Safety: a finalized row is never re-added by a replayed completion
\* (PR 2844 thread on useMessageHandlers.ts).
FinalizedReplaySkipped == ~(finalized /\ replayAdds > 0)

\* Safety: a completion event after a task reset leaves the row rendered.
\* A resumed replay that skips leaves out = "none" forever (PR 2844 CR
\* round 2 thread on CliThinkingRender.tla).
ResumedFinalRestored == ~(finalSeen /\ out = "none")

====
