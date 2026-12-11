---- MODULE MultiFileReadCompletion ----
\* Source: ReadFileTool.executeLegacy per-file task.ask await (multi-file
\* legacy read_file call). Also its outer-catch error say (Task.say).
\* Sink: pushToolResult, the one completion callback the main request loop
\* waits on, and Task.ask's supersede check on lastMessageTs.
\* Failure: a multi-file read sequence stalls instead of completing, so the
\* task appears hung with no completion callback (issue #1902); or an error
\* say takes over the timestamp of a newer pending approval ask, which
\* Task.ask rejects with AskIgnoredError "superseded".
\* Invariants: NoStrandedRead - no trace strands the sequence without a
\* pushed result. ResultPushedAtMostOnce - the callback fires once.
\* LoopDoneImpliesPushed - past the last ask the result is already pushed;
\* pending asks stay outside this guarantee. NoErrorSaySupersede - an error
\* say never supersedes a waiting approval ask.
\* Run each cfg on MultiFileReadCompletionMC.tla. The MC module holds the
\* sabotage values. Base cfg passes; each Variant cfg fails its named one.
\* Expected: base pass; NoGuard fails NoStrandedRead; DoublePush fails
\* ResultPushedAtMostOnce; NoPush fails LoopDoneImpliesPushed; InteractiveSay
\* fails NoErrorSaySupersede.
\* Predicted before the run: base holds in a few dozen states; each sabotage
\* violates exactly its named invariant.
\* Findings: round 1 base pass 6 states; NoGuard fail 3 states
\* (NoStrandedRead); DoublePush fail 6 states (ResultPushedAtMostOnce).
\* Round 2 (PR 2878): loop-exit push merged into the last ask answer (thread
\* 4815431125); other-ask supersede model added (thread 4815431138); sabotage
\* values moved to the MC module (thread 4815431119).
\* Ratchet (PR 2878 round 2): 0 covered, 3 added (NoErrorSaySupersede thread
\* 4815431138, LoopDoneImpliesPushed thread 4815431125, MC module thread
\* 4815431119), 3 gap (threads 4815431127, 4815431131, 4815431133 are
\* test-realism findings the model cannot express; fixed in the vitest spec).
\* Cost: TLC under five seconds per cfg.
\* Round 2 run: base pass 10 states; NoGuard fail 3 (NoStrandedRead);
\* DoublePush fail 8 (ResultPushedAtMostOnce); NoPush fail 6
\* (LoopDoneImpliesPushed); InteractiveSay fail 9 (NoErrorSaySupersede).

EXTENDS Naturals

CONSTANTS MaxFiles

VARIABLES
    \* 1-based index of the next file whose approval ask the sequence issues.
    \* MaxFiles + 1 means every per-file ask has been answered or denied.
    nextFile,
    \* Number of pushToolResult completions the sink has fired. The domain
    \* admits 2 only so the DoublePush sabotage names its own invariant
    \* instead of breaking TypeOK.
    pushed,
    \* run = asks still issuing, complete = result pushed, stranded = the
    \* pre-fix stall: a rejected ask with no branch that ever pushes.
    mode,
    \* A newer approval ask from another tool is waiting on the user.
    otherAskPending,
    \* Sticky: an error say updated lastMessageTs while that ask waited.
    otherAskSuperseded

vars == <<nextFile, pushed, mode, otherAskPending, otherAskSuperseded>>

\* Shipped behavior. The MC module holds the sabotage replacements.
RepairOnReject == TRUE
DoublePushGuard == FALSE
PushWhenLoopDone == TRUE
InteractiveErrorSay == FALSE

TypeOK ==
    /\ mode \in {"run", "complete", "stranded"}
    /\ nextFile \in 1..(MaxFiles + 1)
    /\ pushed \in 0..2
    /\ otherAskPending \in BOOLEAN
    /\ otherAskSuperseded \in BOOLEAN

NoStrandedRead == mode # "stranded"

ResultPushedAtMostOnce == pushed <= 1

\* The loop exit never sits unresolved: once the last ask is answered the
\* result is already pushed. Unresolved asks are outside this guarantee.
LoopDoneImpliesPushed ==
    (nextFile = MaxFiles + 1) => (pushed >= 1 /\ mode = "complete")

\* An error notification never supersedes a newer pending approval.
NoErrorSaySupersede == ~otherAskSuperseded

\* A mid-loop per-file ask comes back answered (approved or denied by user
\* or policy); both continue the loop, so the read step is the oracle here.
AnswerAsk ==
    /\ mode = "run"
    /\ nextFile < MaxFiles
    /\ nextFile' = nextFile + 1
    /\ UNCHANGED <<pushed, mode, otherAskPending, otherAskSuperseded>>

\* The last ask's answer exits the loop and pushes the combined result in
\* the same step: pushToolResult runs synchronously after the loop in code.
FinishOnLastAsk ==
    /\ mode = "run"
    /\ nextFile = MaxFiles
    /\ PushWhenLoopDone
    /\ nextFile' = MaxFiles + 1
    /\ pushed' = 1
    /\ mode' = "complete"
    /\ UNCHANGED <<otherAskPending, otherAskSuperseded>>

\* The fix under test: a rejected ask (AskIgnoredError "superseded", task
\* abort) is caught and the accumulated results are pushed as one error
\* completion, mirroring executeNew's catch.
AbsorbRejectAndComplete ==
    /\ mode = "run"
    /\ nextFile <= MaxFiles
    /\ RepairOnReject
    /\ pushed' = 1
    /\ mode' = "complete"
    /\ UNCHANGED <<nextFile, otherAskPending, otherAskSuperseded>>

\* Sabotage only: the pre-fix escape - nothing ever completes the sequence.
StrandOnReject ==
    /\ mode = "run"
    /\ nextFile <= MaxFiles
    /\ ~RepairOnReject
    /\ mode' = "stranded"
    /\ UNCHANGED <<nextFile, pushed, otherAskPending, otherAskSuperseded>>

\* Sabotage only: the loop exit forgets the push.
ForgetPushOnLoopDone ==
    /\ mode = "run"
    /\ nextFile = MaxFiles
    /\ ~PushWhenLoopDone
    /\ nextFile' = MaxFiles + 1
    /\ UNCHANGED <<pushed, mode, otherAskPending, otherAskSuperseded>>

\* Sabotage only: the completion callback fires twice. Guarded by a
\* FALSE operator so only the cfg override enables it.
DoublePush ==
    /\ mode = "complete"
    /\ DoublePushGuard
    /\ pushed' = 2
    /\ UNCHANGED <<nextFile, mode, otherAskPending, otherAskSuperseded>>

\* A newer approval ask from another tool starts waiting on the user.
OtherAskStarts ==
    /\ ~otherAskPending
    /\ otherAskPending' = TRUE
    /\ UNCHANGED <<nextFile, pushed, mode, otherAskSuperseded>>

\* The error say fires while that ask waits. Non-interactive says leave the
\* ask's timestamp alone; an interactive say takes it over.
ErrorSayWhileOtherPending ==
    /\ otherAskPending
    /\ (IF InteractiveErrorSay
        THEN otherAskSuperseded' = TRUE
        ELSE UNCHANGED otherAskSuperseded)
    /\ UNCHANGED <<nextFile, pushed, mode, otherAskPending>>

Init ==
    /\ mode = "run"
    /\ nextFile = 1
    /\ pushed = 0
    /\ otherAskPending = FALSE
    /\ otherAskSuperseded = FALSE

Next ==
    \/ AnswerAsk
    \/ FinishOnLastAsk
    \/ AbsorbRejectAndComplete
    \/ StrandOnReject
    \/ ForgetPushOnLoopDone
    \/ DoublePush
    \/ OtherAskStarts
    \/ ErrorSayWhileOtherPending

Spec == Init /\ [][Next]_vars
====
