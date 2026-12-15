---- MODULE OpenRouterPlainReasoning ----
\* Subsystem: plain reasoning text round trip through the generic OpenRouter provider.
\* Source: OpenRouterHandler.createMessage yields delta.reasoning text chunks.
\* prepareAssistantMessage stores the reasoning_details value that the handler holds.
\* Sink: buildCleanConversationHistory and convertToOpenAiMessages send it back.
\* The fetcher reader is parseOpenRouterModel. It sets preserveReasoning.
\* The handler reader is getModel. It re-applies the Laguna profile.
\* The plain-block reader is buildCleanConversationHistory. It checks the flag.
\* Expectation before the run (round 4): a stale A overwrite of nonempty
\* B reasoning must fail CurrentTurnOnly. Held values use opaque identity.
\* Expectation before the run: a model that sends only plain reasoning text
\* loses that text. A model that sends reasoning_details keeps that data.
\* Result after the run: Fixed passes. Each variant fails one invariant.
\* Fixed passes all invariants. NoDetails fails DetailsPreserved only.
\* NoFlag fails FlagKeepsSend only. The dry-run review added the flag input.
\* NoGuard fails CurrentTurnOnly only. The generation guard is not in Raw.
\* StaleClear fails CurrentTurnOnly only. It clears the current value.
\* StaleOverwrite fails CurrentTurnOnly only. It wrote A over B reasoning.
\* The Boolean model passed that write. Opaque identity rejects it now.
\* A late finish of turn A must not clear fresh reasoning of turn B.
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
\* Failure 5: turn B stores fresh reasoning and completes.
\* Turn A ends late and clears the shared handler field.
\* The next request loses the fresh reasoning of turn B.
\* Failure 6: turn A and turn B capture different reasoning text.
\* Both captures pass a Boolean check. A stale write of A then
\* satisfies the check after B completes. The sent value is A text.
\* The newer-turn reasoning test in openrouter.spec.ts distinguishes texts.
\*
\* Invariant PlainPreserved: the opposite of Failure 1.
\* A plain-only flagged single turn sends a reasoning entry.
\* Invariant DetailsPreserved: the opposite of Failure 2.
\* A single details turn sends its reasoning_details.
\* Invariant FlagKeepsSend: the opposite of Failure 3.
\* A flagged single plain turn sends on the plain-block channel.
\* Invariant CurrentTurnOnly: the opposite of Failure 4 and Failure 5.
\* After both turns complete, the current value and the sent value
\* equal the reasoning that turn B captured.
\* Fixed is the corrected code. The handler captures plain text as a
\* reasoning.text detail when the stream sent no reasoning_details.
\* The fetcher sets preserveReasoning for poolside/laguna-s-2.1.
\* The handler re-applies the profile to cached and fallback records.
\* The handler generation guard drops a late post-loop write.
\* The next request reads the shared field at send time.
\* A stale write or a stale clear therefore changes the sent value.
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
\* StaleOverwrite keeps the guard. A late finish writes heldA over B.
\* CurrentTurnOnly must fail here. The other invariants are not listed.
\* StaleClear keeps the guard. It clears the current value on a late finish.
\* CurrentTurnOnly must fail here. The other invariants are not listed.
\* The completion of each turn is a separate flag. Turn B completion
\* never disables the late finish of turn A. Turn B captures reasoning
\* of its own. The invariant checks both completion orders.
\* SendB is the next-request step. It reads the shared field at send time.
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
\* Replay of Failure 5: turn B stores fresh reasoning and completes.
\* Turn A ends late. The handler keeps the fresh reasoning of turn B.
\* The newer-turn test pins this order of events.
\* Cost: each TLC run takes less than 1 second. Fixed finds 432 distinct states.
\* Gate: run check.sh on the fix commit. Fixed passes. Raw, NoDetails,
\* NoFlag, NoGuard, StaleClear and StaleOverwrite fail named invariants.
\* The property test must pass.
\* Property test: openrouter.spec.ts pins capture. Storage tests pin storage.
\* The round-trip test pins capture, storage and send-back together.
\* The generation test pins the late-write guard for both channels.
\* The newer-turn test pins the late finish after B completion.
\* Not modeled: the reasoning text, the tool calls and the catalogue fetch.
\* They do not change which reasoning channel the turn uses.
\* Scope: other providers are outside this model. The issue is OpenRouter.
\* Review ratchet: 1 covered, 4 added, 1 gap.
\* The details-path flag finding is covered. The flag only gates plain blocks.
\* The MC module exists. The runner selects it for every config.
\* Variant selection stays in this module. The MC module only extends it.
\* The late-write guard is added. CurrentTurnOnly and NoGuard pin it.
\* The double-assertion finding is a gap. A test cast has no TLA state.
\* The per-turn completion finding is added (PR 2984 round 3).
\* doneA and doneB track completion per turn. heldB captures turn B
\* reasoning. CurrentTurnOnly checks the value after B completes and
\* after a late finish of A. StaleClear pins the clear mutation.
\* The opaque identity finding is added (PR 2984 round 4).
\* heldA, heldB, heldCurrent and sentReasoning carry "A", "B" or "none".
\* Boolean channel inputs stay for availability. StaleOverwrite pins it.

EXTENDS TLC
CONSTANT Variant
VARIABLES plainA, detailsA, plainB, detailsB, flagIn, heldA, heldB, heldCurrent, gen, curGen, doneA, doneB, sentReasoning, sentDone

\* The fetcher profile step. NoFlag drops the record flag at send time.
\* The invariant reads flagIn. It never reads this dropped value.
RecordFlag == IF Variant = "NoFlag" THEN FALSE ELSE TRUE
\* The handler capture steps. Raw drops the plain text channel.
\* NoDetails drops the details channel.
CapturePlainA == IF Variant = "Raw" THEN FALSE ELSE plainA
CaptureDetailsA == IF Variant = "NoDetails" THEN FALSE ELSE detailsA
CapturePlainB == IF Variant = "Raw" THEN FALSE ELSE plainB
CaptureDetailsB == IF Variant = "NoDetails" THEN FALSE ELSE detailsB
\* The generation guard. NoGuard and Raw write without the guard.
Guarded == Variant \in {"Fixed", "NoDetails", "NoFlag", "StaleClear", "StaleOverwrite"}

\* The send step. Two channels carry reasoning to the wire.
\* DetailSent is the stored-detail path. The handler stores captured plain
\* text as a reasoning.text detail. That path needs no flag check.
\* Task passes stored details on. The converter keeps that detail.
\* BlockSent is the plain-block path. Task checks preserveReasoning for it.
\* A record with no flag loses the plain block. The detail path still sends.
HasReasoningA == CaptureDetailsA \/ CapturePlainA
HasReasoningB == CaptureDetailsB \/ CapturePlainB
DetailSent == CaptureDetailsA \/ CapturePlainA
BlockSent == CapturePlainA /\ flagIn /\ RecordFlag
\* The single send-back reads the detail path. BlockSent is separate.
SendBack == DetailSent
\* Held values keep turn identity. "none" means no captured reasoning.
\* "A" and "B" are opaque values for the reasoning that turn captured.
CapturedA == IF HasReasoningA THEN "A" ELSE "none"
CapturedB == IF HasReasoningB THEN "B" ELSE "none"
SentValue == IF SendBack THEN "A" ELSE "none"

Init ==
    /\ plainA \in BOOLEAN
    /\ detailsA \in BOOLEAN
    /\ plainB \in BOOLEAN
    /\ detailsB \in BOOLEAN
    /\ flagIn \in BOOLEAN
    /\ heldA = "none"
    /\ heldB = "none"
    /\ heldCurrent = "none"
    /\ gen = 0
    /\ curGen = 0
    /\ doneA = FALSE
    /\ doneB = FALSE
    /\ sentReasoning = "none"
    /\ sentDone = FALSE

\* One streamed turn stores one channel. Each finish step sends it back.
\* The within-turn counter never equals a stale generation value.

\* Turn A marks generation 1 and captures its channel as heldA.
\* It does not write heldCurrent in this step. The write step follows.
StartA ==
    /\ gen = 0
    /\ ~doneA
    /\ gen' = 1
    /\ heldA' = CapturedA
    /\ UNCHANGED <<plainA, detailsA, plainB, detailsB, flagIn, heldB, heldCurrent, curGen, doneA, doneB, sentReasoning, sentDone>>

\* Turn B starts after turn A. It sets curGen to 2 and clears heldCurrent.
\* It captures its own channel as heldB. It does not write heldCurrent yet.
StartB ==
    /\ gen = 1
    /\ curGen = 0
    /\ ~doneB
    /\ curGen' = 2
    /\ gen' = gen
    /\ heldCurrent' = "none"
    /\ heldB' = CapturedB
    /\ UNCHANGED <<plainA, detailsA, plainB, detailsB, flagIn, heldA, doneA, doneB, sentReasoning, sentDone>>

\* Turn A ends. A guarded write lands only if curGen still equals gen.
\* An unguarded write lands always. NoGuard and Raw are unguarded.
\* StaleClear clears the current value on this late finish.
FinishA ==
    /\ gen = 1
    /\ curGen = 2
    /\ ~doneA
    /\ heldCurrent' = IF Variant = "StaleOverwrite" /\ heldB = "B" /\ heldA = "A" THEN heldA ELSE (IF Variant = "StaleClear" THEN "none" ELSE (IF Guarded THEN (IF curGen = gen THEN heldA ELSE heldCurrent) ELSE heldA))
    /\ doneA' = TRUE
    /\ UNCHANGED <<plainA, detailsA, plainB, detailsB, flagIn, heldA, heldB, gen, curGen, doneB, sentReasoning, sentDone>>

\* Turn B ends. In the two-turn case it writes heldB to heldCurrent.
\* This write has no guard. Turn B is the current turn.
\* It writes its own value. In the single-turn case it writes heldA.
\* A later SendB step reads the shared field for the next request.
FinishB ==
    /\ ~doneB
    /\ heldCurrent' = IF curGen = 2 THEN heldB ELSE heldA
    /\ doneB' = TRUE
    /\ UNCHANGED <<plainA, detailsA, plainB, detailsB, flagIn, heldA, heldB, gen, curGen, doneA, sentReasoning, sentDone>>

\* The next request sends the shared field. SendB reads heldCurrent.
\* In the single-turn case it reads the plain send-back instead.
SendB ==
    /\ doneB
    /\ ~sentDone
    /\ sentReasoning' = IF curGen = 2 THEN heldCurrent ELSE SentValue
    /\ sentDone' = TRUE
    /\ UNCHANGED <<plainA, detailsA, plainB, detailsB, flagIn, heldA, heldB, heldCurrent, gen, curGen, doneA, doneB>>

Spec == Init /\ [][StartA \/ StartB \/ FinishA \/ FinishB \/ SendB]_<<plainA, detailsA, plainB, detailsB, flagIn, heldA, heldB, heldCurrent, gen, curGen, doneA, doneB, sentReasoning, sentDone>>

TypeOK == plainA \in BOOLEAN /\ detailsA \in BOOLEAN
          /\ plainB \in BOOLEAN /\ detailsB \in BOOLEAN
          /\ flagIn \in BOOLEAN
          /\ heldA \in {"A", "B", "none"}
          /\ heldB \in {"A", "B", "none"}
          /\ heldCurrent \in {"A", "B", "none"}
          /\ gen \in {0, 1}
          /\ curGen \in {0, 2}
          /\ doneA \in BOOLEAN
          /\ doneB \in BOOLEAN
          /\ sentReasoning \in {"A", "B", "none"}
          /\ sentDone \in BOOLEAN

PlainPreserved == doneB /\ sentDone /\ curGen = 0 /\ plainA /\ ~detailsA /\ flagIn
                  => sentReasoning = "A"
DetailsPreserved == doneB /\ sentDone /\ curGen = 0 /\ detailsA
                    => sentReasoning = "A"
FlagKeepsSend == doneB /\ sentDone /\ curGen = 0 /\ flagIn /\ plainA
                 => BlockSent = TRUE
CurrentTurnOnly == doneA /\ doneB /\ sentDone /\ curGen = 2
                   => heldCurrent = heldB /\ sentReasoning = heldB

====
