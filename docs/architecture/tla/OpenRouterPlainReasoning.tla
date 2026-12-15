---- MODULE OpenRouterPlainReasoning ----
\* Subsystem: plain reasoning text round trip through the generic OpenRouter provider.
\* Source: OpenRouterHandler.createMessage yields delta.reasoning text chunks.
\* prepareAssistantMessage stores the reasoning_details value that the handler holds.
\* Sink: buildCleanConversationHistory and convertToOpenAiMessages send it back.
\* The fetcher reader is parseOpenRouterModel. It sets preserveReasoning.
\* The handler reader is getModel. It re-applies the Laguna profile.
\* The plain-block reader is buildCleanConversationHistory. It checks the flag.
\* Expectation before the run: a model that sends only plain reasoning text
\* loses that text. A model that sends reasoning_details keeps that data.
\* Result after the run: Fixed passes in 48 states. Each variant fails one invariant.
\* Fixed passes all invariants. NoDetails fails DetailsPreserved only.
\* NoFlag fails FlagKeepsSend only. The dry-run review added the flag input.
\* NoGuard fails CurrentTurnOnly only. The generation guard is not in Raw.
\*
\* Failure 1: a turn sends only plain reasoning text. The next request sends
\* no reasoning for that turn. The model derives the same reasoning again.
\* Failure 2: a turn sends reasoning_details data. The next request sends
\* no reasoning_details for that turn. The model derives it again.
\* Failure 3: the model record carries no preserveReasoning flag.
\* A stored plain reasoning block is stripped. The text never reaches the wire.
\* Failure 4: an older stream ends after a newer turn starts.
\* The older stream writes its reasoning to the shared handler field.
\* The newer turn persists the old reasoning. The next request sends it back.
\*
\* Invariant PlainPreserved: the opposite of Failure 1.
\* A plain-only flagged single turn sends a reasoning entry.
\* Invariant DetailsPreserved: the opposite of Failure 2.
\* A single details turn sends its reasoning_details.
\* Invariant FlagKeepsSend: the opposite of Failure 3.
\* A flagged single plain turn sends on the plain-block channel.
\* Invariant CurrentTurnOnly: the opposite of Failure 4.
\* A turn that starts later never holds an older turn reasoning value.
\*
\* Fixed is the corrected code. The handler captures plain text as a
\* reasoning.text detail when the stream sent no reasoning_details.
\* The fetcher sets preserveReasoning for poolside/laguna-s-2.1.
\* The handler re-applies the profile to cached and fallback records.
\* The handler generation guard drops a late post-loop write.
\* Raw is the code before the plain capture and the generation guard.
\* The handler drops plain text. PlainPreserved must fail here.
\* NoDetails drops captured reasoning_details. DetailsPreserved must fail.
\* NoFlag drops the record flag. FlagKeepsSend must fail here.
\* The NoFlag cfg checks FlagKeepsSend only.
\* The record-flag drop removes the plain-block send. The detail path still sends.
\* The invariants read the single-turn sends only. Cross-turn sends stay separate.
\* Each variant cfg checks its named invariant only.
\* NoGuard keeps capture. It removes the generation guard only.
\* CurrentTurnOnly must fail here. The other invariants are not listed.
\*
\* Replay on the real code: a plain reasoning stream leaves
\* getReasoningDetails undefined before the fix. The test shows the drop.
\* Replay of the fetcher: parseOpenRouterModel never sets preserveReasoning
\* for poolside/laguna-s-2.1 before the fix. The test shows the drop.
\* Replay of the send-back: storage and history cleaning pass the detail on
\* without the flag check. The synthetic detail travels the details path.
\* FlagKeepsSend checks the plain-block channel. Only that channel reads the flag.
\* The round-trip test asserts the detail in the outgoing request body.
\* Replay of the late write: test turn A pauses mid-stream. Turn B starts.
\* Turn A ends. The handler holds no stale value. The generation test pins it.
\* Cost: each TLC run takes less than 1 second. Fixed finds 48 distinct states.
\* Gate: run check.sh on the fix commit. Fixed passes. Raw, NoDetails,
\* NoFlag and NoGuard fail their named invariants. The property test must pass.
\* Property test: openrouter.spec.ts pins capture. Storage tests pin storage.
\* The round-trip test pins capture, storage and send-back together.
\* The generation test pins the late-write guard for both channels.
\* Not modeled: the reasoning text, the tool calls and the catalogue fetch.
\* They do not change which reasoning channel the turn uses.
\* Scope: other providers are outside this model. The issue is OpenRouter.
\* Review ratchet: 1 covered, 2 added, 1 gap.
\* The details-path flag finding is covered. The flag only gates plain blocks.
\* The MC module exists. The runner selects it for every config.
\* Variant selection stays in this module. The MC module only extends it.
\* The late-write guard is added. CurrentTurnOnly and NoGuard pin it.
\* The double-assertion finding is a gap. A test cast has no TLA state.

EXTENDS TLC
CONSTANT Variant
VARIABLES plainIn, detailsIn, flagIn, heldA, heldCurrent, gen, curGen, phase, sentReasoning

\* The fetcher profile step. NoFlag drops the record flag at send time.
\* The invariant reads flagIn. It never reads this dropped value.
RecordFlag == IF Variant = "NoFlag" THEN FALSE ELSE TRUE
\* The handler capture step. Raw drops the plain text channel.
CapturePlain == IF Variant = "Raw" THEN FALSE ELSE plainIn
\* The details capture step. NoDetails drops the details channel.
CaptureDetails == IF Variant = "NoDetails" THEN FALSE ELSE detailsIn
\* The generation guard. NoGuard and Raw write without the guard.
Guarded == Variant \in {"Fixed", "NoDetails", "NoFlag"}

\* The send step. Two channels carry reasoning to the wire.
\* DetailSent is the stored-detail path. The handler stores captured plain
\* text as a reasoning.text detail. That path needs no flag check.
\* Task passes stored details on. The converter keeps that detail.
\* BlockSent is the plain-block path. Task checks preserveReasoning for it.
\* A record with no flag loses the plain block. The detail path still sends.
HasReasoning == CaptureDetails \/ CapturePlain
DetailSent == HasReasoning
BlockSent == CapturePlain /\ flagIn /\ RecordFlag
\* The single send-back reads the detail path. BlockSent is separate.
SendBack == DetailSent

Init ==
    /\ plainIn \in BOOLEAN
    /\ detailsIn \in BOOLEAN
    /\ flagIn \in BOOLEAN
    /\ heldA = FALSE
    /\ heldCurrent = FALSE
    /\ gen = 0
    /\ curGen = 0
    /\ phase = "streamed"
    /\ sentReasoning = FALSE

\* One streamed turn stores one channel. FinishB sends it back.
\* The within-turn counter never equals a stale generation value.

\* Turn A marks generation 1 and captures its channel as heldA.
\* It does not write heldCurrent in this step. The write step follows.
StartA ==
    /\ phase = "streamed"
    /\ gen = 0
    /\ gen' = 1
    /\ heldA' = HasReasoning
    /\ UNCHANGED <<plainIn, detailsIn, flagIn, heldCurrent, curGen, phase, sentReasoning>>

\* Turn B starts after turn A. It sets curGen to 2 and clears heldCurrent.
StartB ==
    /\ phase = "streamed"
    /\ gen = 1
    /\ curGen = 0
    /\ curGen' = 2
    /\ gen' = gen
    /\ heldCurrent' = FALSE
    /\ UNCHANGED <<plainIn, detailsIn, flagIn, heldA, phase, sentReasoning>>

\* Turn A ends. A guarded write lands only if curGen still equals gen.
\* An unguarded write lands always. NoGuard and Raw are unguarded.
FinishA ==
    /\ phase = "streamed"
    /\ gen = 1
    /\ curGen = 2
    /\ heldCurrent' = IF Guarded THEN (IF curGen = gen THEN heldA ELSE heldCurrent) ELSE heldA
    /\ UNCHANGED <<plainIn, detailsIn, flagIn, heldA, gen, curGen, phase, sentReasoning>>

\* Turn B ends with no reasoning of its own. It reads heldCurrent.
FinishB ==
    /\ phase = "streamed"
    /\ sentReasoning' = IF curGen = 2 THEN heldCurrent ELSE SendBack
    /\ phase' = "sent"
    /\ UNCHANGED <<plainIn, detailsIn, flagIn, heldA, heldCurrent, gen, curGen>>

Spec == Init /\ [][StartA \/ StartB \/ FinishA \/ FinishB]_<<plainIn, detailsIn, flagIn, heldA, heldCurrent, gen, curGen, phase, sentReasoning>>

TypeOK == plainIn \in BOOLEAN /\ detailsIn \in BOOLEAN
          /\ flagIn \in BOOLEAN
                /\ heldA \in BOOLEAN
          /\ heldCurrent \in BOOLEAN
          /\ gen \in {0, 1}
          /\ curGen \in {0, 2}
          /\ phase \in {"streamed", "sent"}
          /\ sentReasoning \in BOOLEAN

PlainPreserved == phase = "sent" /\ curGen = 0 /\ plainIn /\ ~detailsIn /\ flagIn
                  => sentReasoning = TRUE
DetailsPreserved == phase = "sent" /\ curGen = 0 /\ detailsIn
                    => sentReasoning = TRUE
FlagKeepsSend == phase = "sent" /\ curGen = 0 /\ flagIn /\ plainIn
                 => BlockSent = TRUE
CurrentTurnOnly == phase = "sent" /\ curGen = 2 => sentReasoning = FALSE

====
