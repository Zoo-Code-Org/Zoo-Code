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

====
