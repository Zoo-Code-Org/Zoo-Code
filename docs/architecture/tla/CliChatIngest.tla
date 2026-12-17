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
\* Failure 3: a partial of a present row sits in the streaming debounce queue,
\* and a flush that runs after the final restores the stale partial over it.
\* Invariant: FinalVersionPreserved (the flush trace reaches the violation).
\* Model: two say-message ids. A partial carries empty text (the reported case),
\* a final carries the full text and can itself be empty. The first final fixes
\* the text; later deliveries repeat it, because state snapshots resend history.
\* No partial follows a final for the same id. The first partial of a new row
\* appends at once; a partial of a present row only queues. Flush models the
\* debounce flush; the delay and batching across ids are oracles. Role mapping,
\* tool data and the first-text skip are oracles. Assistant say messages only:
\* user and tool rows are outside this model.
\* Run each config on CliChatIngestMC.tla. The MC module holds the sabotage forms.
\* Expected before the run: the base cfg passes; DropsFinal fails
\* FinalVersionPreserved (drop); QueuedFlush fails FinalVersionPreserved (flush);
\* Placeholder fails NoLiteralEllipsis.
\* Result: the base cfg passes in 25 distinct states. DropsFinal fails
\* FinalVersionPreserved (final of a seen id dropped). QueuedFlush fails
\* FinalVersionPreserved (flush after final restores the queued partial).
\* Placeholder fails NoLiteralEllipsis (empty partial renders as "...").
\* Cost: TLC runs in under 1 second.
\* Review (PR 2839): 0 covered, 2 added (queued variable + Flush action and the
\* FinalClearsQueued sabotage for finding 4803299730; queue-clear rule for
\* finding 4803299722), 0 gap.
CONSTANT Id    \* say-message ids (timestamps) the TUI ingests

VARIABLES
    present,     \* the store holds a row for the id
    content,     \* the text the store holds for the id
    partialFlag, \* the stored row is a streaming partial
    finalText,   \* text of the last final delivered for the id; NoFinal = none
    queued       \* a partial of a present row sits in the debounce queue

NoFinal == "NONE"
PartialText == ""           \* the reported partial is empty
FinalTexts == {"", "f"}     \* a final can itself be empty

IsFinalized(i) == present[i] /\ ~partialFlag[i]

Init ==
    /\ present = [i \in Id |-> FALSE]
    /\ content = [i \in Id |-> ""]
    /\ partialFlag = [i \in Id |-> FALSE]
    /\ finalText = [i \in Id |-> NoFinal]
    /\ queued = [i \in Id |-> FALSE]

\* A partial of a live id. A new row appends at once; a partial of a present
\* row only queues, so the row text is unchanged until the flush.
Partial(i) ==
    /\ ~IsFinalized(i)
    /\ finalText' = finalText
    /\ (IF ~present[i]
        THEN /\ present' = [present EXCEPT ![i] = TRUE]
             /\ content' = [content EXCEPT ![i] = PartialText]
             /\ partialFlag' = [partialFlag EXCEPT ![i] = TRUE]
             /\ queued' = [queued EXCEPT ![i] = FALSE]
        ELSE (/\ UNCHANGED <<present, content, partialFlag>>
              /\ queued' = [queued EXCEPT ![i] = TRUE]))

\* The debounce flush: the queued partial becomes the visible row.
Flush(i) ==
    /\ queued[i]
    /\ content' = [content EXCEPT ![i] = PartialText]
    /\ partialFlag' = [partialFlag EXCEPT ![i] = TRUE]
    /\ queued' = [queued EXCEPT ![i] = FALSE]
    /\ UNCHANGED <<present, finalText>>

\* A final of a live id carries the full text. Fixed ingest: a final of a seen
\* id corrects the stored copy in place and clears the queue entry, so a later
\* flush cannot restore the stale partial. Sabotage IngestFinalUpdatesSeenDrop:
\* the shipped v1 guard drops the final. Sabotage FinalClearsQueuedDrop: the
\* final is applied but the queue entry survives.
IngestFinalUpdatesSeen(i, t) == TRUE
FinalClearsQueued(i, t) == TRUE

Final(i, t) ==
    /\ t \in FinalTexts
    /\ finalText[i] \in {NoFinal, t}
    /\ (IF present[i] /\ ~IngestFinalUpdatesSeen(i, t)
        THEN /\ finalText' = [finalText EXCEPT ![i] = t]
             /\ UNCHANGED <<present, content, partialFlag, queued>>
        ELSE /\ present' = [present EXCEPT ![i] = TRUE]
             /\ content' = [content EXCEPT ![i] = t]
             /\ partialFlag' = [partialFlag EXCEPT ![i] = FALSE]
             /\ finalText' = [finalText EXCEPT ![i] = t]
             /\ queued' = [queued EXCEPT ![i] =
                 IF FinalClearsQueued(i, t) THEN FALSE ELSE queued[i]])

Next == \E i \in Id : Partial(i) \/ Flush(i) \/ \E t \in FinalTexts : Final(i, t)

Spec == Init /\ [][Next]_<<present, content, partialFlag, finalText, queued>>

TypeOK ==
    /\ present \in [Id -> BOOLEAN]
    /\ content \in [Id -> {PartialText} \cup FinalTexts]
    /\ partialFlag \in [Id -> BOOLEAN]
    /\ finalText \in [Id -> {NoFinal} \cup FinalTexts]
    /\ queued \in [Id -> BOOLEAN]
    /\ \A i \in Id :
        ~present[i] => content[i] = "" /\ ~partialFlag[i] /\ finalText[i] = NoFinal /\ ~queued[i]

\* Safety Rule 1: the store never keeps an older copy once a final arrived.
\* Covers the drop guard and the queued partial that flushes after a final.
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
