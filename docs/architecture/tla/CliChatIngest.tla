---- MODULE CliChatIngest ----
\* Source: handleExtensionMessage delivers a say event to handleSayMessage in
\* apps/cli/src/ui/hooks/useMessageHandlers.ts (messageUpdated events and state
\* replay over clineMessages).
\* Sink: the CLI message store (store.addMessage and store.updateMessage in
\* apps/cli/src/ui/store.ts) and the ChatHistoryItem renderer in
\* apps/cli/src/ui/components/ChatHistoryItem.tsx.
\* Failure 1: a message that streams a partial first enters the seen-set, so the
\* final version under the same id is dropped and the TUI keeps the stale copy
\* while ui_messages.json holds the full text. Invariant: FinalVersionPreserved.
\* Failure 2: an assistant message with no text renders the "..." placeholder
\* default as message content. Invariant: NoLiteralEllipsis.
\* Model: two say-message ids. A partial carries empty text (the reported case),
\* a final carries the full text and can itself be empty. The first final fixes
\* the text; later deliveries repeat it, because state snapshots resend history.
\* No partial follows a final for the same id. Role mapping, tool data, the
\* debounce timer and the first-text skip are oracles. Assistant say messages
\* only: user and tool rows are outside this model.
\* Run each config on CliChatIngestMC.tla. The MC module holds the sabotage forms.
\* Expected before the run: the base cfg passes; DropsFinal fails
\* FinalVersionPreserved; Placeholder fails NoLiteralEllipsis.
\* Result: the base cfg passes in 16 distinct states. DropsFinal fails
\* FinalVersionPreserved (final of a seen id dropped, 8 states explored).
\* Placeholder fails NoLiteralEllipsis (empty partial renders as "...").
\* Cost: TLC runs in under 1 second.
CONSTANT Id    \* say-message ids (timestamps) the TUI ingests

VARIABLES
    present,     \* the store holds a row for the id
    content,     \* the text the store holds for the id
    partialFlag, \* the stored row is a streaming partial
    finalText    \* text of the last final delivered for the id; NoFinal = none

NoFinal == "NONE"
PartialText == ""           \* the reported partial is empty
FinalTexts == {"", "f"}     \* a final can itself be empty

IsFinalized(i) == present[i] /\ ~partialFlag[i]

Init ==
    /\ present = [i \in Id |-> FALSE]
    /\ content = [i \in Id |-> ""]
    /\ partialFlag = [i \in Id |-> FALSE]
    /\ finalText = [i \in Id |-> NoFinal]

\* A partial of a live id: the store holds the streamed text.
Partial(i) ==
    /\ ~IsFinalized(i)
    /\ present' = [present EXCEPT ![i] = TRUE]
    /\ content' = [content EXCEPT ![i] = PartialText]
    /\ partialFlag' = [partialFlag EXCEPT ![i] = TRUE]
    /\ finalText' = finalText

\* A final of a live id carries the full text. Fixed ingest: a final of a seen
\* id corrects the stored copy in place. Sabotage IngestFinalUpdatesSeenDrop:
\* the shipped guard drops it and keeps the stale copy.
IngestFinalUpdatesSeen(i, t) == TRUE

Final(i, t) ==
    /\ t \in FinalTexts
    /\ finalText[i] \in {NoFinal, t}
    /\ (IF present[i] /\ ~IngestFinalUpdatesSeen(i, t)
        THEN /\ finalText' = [finalText EXCEPT ![i] = t]
             /\ UNCHANGED <<present, content, partialFlag>>
        ELSE /\ present' = [present EXCEPT ![i] = TRUE]
             /\ content' = [content EXCEPT ![i] = t]
             /\ partialFlag' = [partialFlag EXCEPT ![i] = FALSE]
             /\ finalText' = [finalText EXCEPT ![i] = t])

Next == \E i \in Id : Partial(i) \/ \E t \in FinalTexts : Final(i, t)

Spec == Init /\ [][Next]_<<present, content, partialFlag, finalText>>

TypeOK ==
    /\ present \in [Id -> BOOLEAN]
    /\ content \in [Id -> {PartialText} \cup FinalTexts]
    /\ partialFlag \in [Id -> BOOLEAN]
    /\ finalText \in [Id -> {NoFinal} \cup FinalTexts]
    /\ \A i \in Id :
        ~present[i] => content[i] = "" /\ ~partialFlag[i] /\ finalText[i] = NoFinal

\* Safety Rule 1: the store never keeps an older copy once a final arrived.
FinalVersionPreserved ==
    \A i \in Id :
        finalText[i] /= NoFinal =>
            present[i] /\ content[i] = finalText[i] /\ ~partialFlag[i]

\* The screen text of a row: an empty assistant bubble is hidden.
HiddenText == "HIDDEN"
RenderVisible(i) ==
    IF ~present[i] THEN HiddenText
    ELSE IF content[i] = "" THEN HiddenText
    ELSE content[i]

\* Safety Rule 2: no row shows an empty string or the ellipsis as content.
NoLiteralEllipsis ==
    \A i \in Id : RenderVisible(i) /= "..." /\ RenderVisible(i) /= ""

====
