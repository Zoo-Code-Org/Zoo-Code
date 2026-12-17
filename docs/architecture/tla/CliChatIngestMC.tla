---- MODULE CliChatIngestMC ----
\* Model-checking settings for CliChatIngest.
EXTENDS CliChatIngest

\* Sabotage: the shipped guard in handleSayMessage drops the final of a seen id.
IngestFinalUpdatesSeenDrop(i, t) == FALSE

\* Sabotage: the shipped "..." placeholder default renders empty text as content.
RenderVisiblePlaceholder(i) ==
    IF ~present[i] THEN HiddenText
    ELSE IF content[i] = "" THEN "..."
    ELSE content[i]

\* Sabotage: updateMessage applies a final but leaves the queued entry, so the
\* debounce flush restores the stale partial over the final (PR 2839, 4803299730).
FinalClearsQueuedDrop(i, t) == FALSE

====
