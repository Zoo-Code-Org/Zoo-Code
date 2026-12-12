---- MODULE CliThinkingRenderMC ----
\* Model-checking settings for CliThinkingRender. Each Render* operator is one
\* component variant; each Guard* operator is one guard variant; each Replay*
\* operator is one replay-guard variant; each Reset* operator is one reset
\* variant.
EXTENDS CliThinkingRender

RenderFixed == "fixed"            \* The fixed component.
RenderRaw == "raw"                \* The old component: raw view for every row.
RenderCollapseAll == "collapseall" \* Over-corrected: collapses streaming rows.

GuardKeeps == FALSE      \* The fixed guard: a completion of a seen row applies.
GuardDropsTrue == TRUE   \* The old guard: drops the completion of a seen row.

ReplayToolFalse == FALSE     \* The fixed guard: a replayed tool final is dropped.
ReplayToolTrue == TRUE       \* Sabotage: accepts every non-reasoning final (PR 2844 thread 1).
ReplayFinalizedFalse == FALSE \* The fixed guard: a finalized replay is skipped.
ReplayFinalizedTrue == TRUE   \* Sabotage: re-adds a finalized row (PR 2844 thread 2).

ResetClearsFinalized == FALSE \* The fixed clear calls: the finalized mark is dropped.
ResetRetainsFinalizedTrue == TRUE \* Sabotage: the finalized mark survives the reset (PR 2844 round 2).

====
