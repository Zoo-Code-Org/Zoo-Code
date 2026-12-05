---- MODULE CliThinkingRenderMC ----
\* Model-checking settings for CliThinkingRender. Each Render* operator is one
\* component variant; each Guard* operator is one guard variant.
EXTENDS CliThinkingRender

RenderFixed == "fixed"            \* The fixed component.
RenderRaw == "raw"                \* The old component: raw view for every row.
RenderCollapseAll == "collapseall" \* Over-corrected: collapses streaming rows.

GuardKeeps == FALSE      \* The fixed guard: a completion of a seen row applies.
GuardDropsTrue == TRUE   \* The old guard: drops the completion of a seen row.

====
