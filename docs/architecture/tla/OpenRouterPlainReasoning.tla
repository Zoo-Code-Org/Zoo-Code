---- MODULE OpenRouterPlainReasoning ----
\* Subsystem: plain reasoning text round trip through the generic OpenRouter provider.
\* Source: OpenRouterHandler.createMessage yields delta.reasoning text chunks.
\* prepareAssistantMessage stores the reasoning text that Task accumulated.
\* Sink: buildCleanConversationHistory and convertToOpenAiMessages send it back.
\* The fetcher reader is parseOpenRouterModel. It sets preserveReasoning.
\* The handler reader is getModel. It re-applies the Laguna profile.
\* Expectation before the run: a model that sends only plain reasoning text
\* loses that text. A model that sends reasoning_details keeps that data.
\* Result after the run: as expected. Raw fails PlainPreserved only.
\* Fixed passes all invariants. NoDetails fails DetailsPreserved only.
\* NoFlag fails FlagKeepsSend only. The dry-run review added the flag input.
\*
\* Failure 1: a turn sends only plain reasoning text. The next request sends
\* no reasoning for that turn. The model derives the same reasoning again.
\* Failure 2: a turn sends reasoning_details data. The next request sends
\* no reasoning_details for that turn. The model derives it again.
\* Failure 3: the model record carries no preserveReasoning flag.
\* A stored plain reasoning block is stripped. The text never reaches the wire.
\*
\* Invariant PlainPreserved: the opposite of Failure 1.
\* A plain-only flagged turn sends a reasoning entry on the next request.
\* Invariant DetailsPreserved: the opposite of Failure 2.
\* A details turn sends its reasoning_details on the next request.
\* Invariant FlagKeepsSend: the opposite of Failure 3.
\* A flagged turn with any reasoning sends a reasoning entry.
\*
\* Fixed is the corrected code. The handler captures plain text as a
\* reasoning.text detail when the stream sent no reasoning_details.
\* The fetcher sets preserveReasoning for poolside/laguna-s-2.1.
\* The handler re-applies the profile to cached and fallback records.
\* Raw is the code before this change. The handler drops plain text.
\* PlainPreserved must fail here. DetailsPreserved must still hold.
\* NoDetails drops captured reasoning_details. DetailsPreserved must fail.
\* NoFlag drops the record flag. FlagKeepsSend must fail here.
\* The NoFlag cfg checks FlagKeepsSend only.
\* The record-flag drop also violates PlainPreserved.
\* That is the Failure 3 mechanism. Plain capture loss also violates FlagKeepsSend.
\* Each variant cfg checks its named invariant only.
\*
\* Replay on the real code: a plain reasoning stream leaves
\* getReasoningDetails undefined before the fix. The test shows the drop.
\* Replay of the fetcher: parseOpenRouterModel never sets preserveReasoning
\* for poolside/laguna-s-2.1 before the fix. The test shows the drop.
\* Replay of the round trip: storage and history cleaning pass the detail on.
\* The round-trip test asserts the detail in the outgoing request body.
\* Cost: each TLC run takes less than 1 second. Eight input states only.
\* Gate: run check.sh on the fix commit. Fixed passes. Raw, NoDetails and
\* NoFlag fail their named invariants. The property test must pass.
\* Property test: openrouter.spec.ts pins capture. Storage tests pin storage.
\* The round-trip test pins capture, storage and send-back together.
\* Not modeled: the reasoning text, the tool calls and the catalogue fetch.
\* They do not change which reasoning channel the turn uses.
\* Scope: other providers are outside this model. The issue is OpenRouter.
\* Review ratchet: 0 covered, 2 added, 0 gap. The flag input came from review.
\* The grounded flag check came from the NoFlag vacuity probe.
\* NoFlag passed when the invariant read its own dropped flag.
\* FlagKeepsSend now reads the input flag. NoFlag drops the send.

EXTENDS TLC
CONSTANT Variant
VARIABLES plainIn, detailsIn, flagIn, phase, sentReasoning

\* The fetcher profile step. NoFlag drops the record flag at send time.
\* The invariant reads flagIn. It never reads this dropped value.
RecordFlag == IF Variant = "NoFlag" THEN FALSE ELSE TRUE
\* The handler capture step. Raw drops the plain text channel.
CapturePlain == IF Variant = "Raw" THEN FALSE ELSE plainIn
\* The details capture step. NoDetails drops the details channel.
CaptureDetails == IF Variant = "NoDetails" THEN FALSE ELSE detailsIn

\* The send step. A stored detail needs the record flag to reach the wire.
\* buildCleanConversationHistory strips an unflagged plain block.
\* It passes stored reasoning_details on without the flag check.
HasReasoning == CaptureDetails \/ CapturePlain
SendBack == HasReasoning /\ (CaptureDetails \/ (RecordFlag /\ flagIn))

Init ==
    /\ plainIn \in BOOLEAN
    /\ detailsIn \in BOOLEAN
    /\ flagIn \in BOOLEAN
    /\ phase = "streamed"
    /\ sentReasoning = FALSE

\* One streamed turn stores one channel. The next step sends it back.
Next ==
    /\ phase = "streamed"
    /\ sentReasoning' = SendBack
    /\ phase' = "sent"
    /\ UNCHANGED <<plainIn, detailsIn, flagIn>>

Spec == Init /\ [][Next]_<<plainIn, detailsIn, flagIn, phase, sentReasoning>>

TypeOK == plainIn \in BOOLEAN /\ detailsIn \in BOOLEAN
          /\ flagIn \in BOOLEAN
          /\ phase \in {"streamed", "sent"}
          /\ sentReasoning \in BOOLEAN

PlainPreserved == phase = "sent" /\ plainIn /\ ~detailsIn /\ flagIn
                  => sentReasoning = TRUE
DetailsPreserved == phase = "sent" /\ detailsIn
                    => sentReasoning = TRUE
FlagKeepsSend == phase = "sent" /\ flagIn /\ (plainIn \/ detailsIn)
                 => sentReasoning = TRUE

====
