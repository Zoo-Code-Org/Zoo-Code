---- MODULE MultiFileReadCompletion ----
\* Source: ReadFileTool.executeLegacy per-file task.ask await (multi-file
\* legacy read_file call).
\* Sink: pushToolResult, the one completion callback the main request loop
\* waits on (userMessageContentReady / hasCompleteToolResultsForCurrentTurn).
\* Failure: a multi-file read sequence stalls instead of completing, so the
\* task appears hung with no completion callback (issue #1902).
\* Invariants: NoStrandedRead - no reachable trace strands the sequence
\* without a pushed result. ResultPushedAtMostOnce - the callback fires once.
\* Expected: base cfg passes (rejected ask absorbed by the error-completion
\* branch, the fix). NoGuard cfg fails NoStrandedRead - it models the pre-fix
\* code where an AskIgnoredError/abort escape leaves no successor that pushes
\* a result. DoublePush cfg fails ResultPushedAtMostOnce - the exactly-once
\* guard.
\* Predicted before the run: base holds with a few dozen states; NoGuard
\* violates NoStrandedRead at the first rejected ask; DoublePush violates
\* ResultPushedAtMostOnce at the second push.
\* Findings: base pass 6 states; NoGuard fail 3 states (NoStrandedRead);
\* DoublePush fail 6 states (ResultPushedAtMostOnce). Counterexample replay:
\* the strand trace matches the RED unit test (superseded ask on a later
\* file, no pushToolResult). False alarm check: CompleteNormally from
\* nextFile = MaxFiles + 1 mirrors the loop exit, no impossible inputs.
\* Ratchet: 0 covered, 0 added, 0 gap (first version).
\* Cost: about ten agent minutes; TLC runs under five seconds.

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
    mode

vars == <<nextFile, pushed, mode>>

\* The shipped fix: a rejected mid-sequence ask is absorbed and the
\* sequence still completes with an error result.
RepairOnReject == TRUE
\* Sabotage override: the pre-fix behavior, where the rejection escapes.
NoRepairOnReject == FALSE

TypeOK ==
    /\ mode \in {"run", "complete", "stranded"}
    /\ nextFile \in 1..(MaxFiles + 1)
    /\ pushed \in 0..2

NoStrandedRead == mode # "stranded"

ResultPushedAtMostOnce == pushed <= 1

\* A per-file ask comes back answered (approved or denied by user or
\* policy); both continue the loop, so the read step is the oracle here.
AnswerAsk ==
    /\ mode = "run"
    /\ nextFile <= MaxFiles
    /\ nextFile' = nextFile + 1
    /\ UNCHANGED <<pushed, mode>>

\* The fix under test: a rejected ask (AskIgnoredError "superseded", task
\* abort) is caught and the accumulated results are pushed as one error
\* completion, mirroring executeNew's catch.
AbsorbRejectAndComplete ==
    /\ mode = "run"
    /\ nextFile <= MaxFiles
    /\ RepairOnReject
    /\ pushed' = 1
    /\ mode' = "complete"
    /\ UNCHANGED nextFile

\* Sabotage only: the pre-fix escape - nothing ever completes the sequence.
StrandOnReject ==
    /\ mode = "run"
    /\ nextFile <= MaxFiles
    /\ ~RepairOnReject
    /\ mode' = "stranded"
    /\ UNCHANGED <<nextFile, pushed>>

\* Every per-file ask was answered; the loop exits and pushes the combined
\* result once.
CompleteNormally ==
    /\ mode = "run"
    /\ nextFile = MaxFiles + 1
    /\ pushed' = 1
    /\ mode' = "complete"
    /\ UNCHANGED nextFile

\* Sabotage control: FALSE in the module, so the base model never double
\* pushes; the DoublePush cfg maps it to EnableDoublePush.
DoublePushGuard == FALSE
EnableDoublePush == TRUE

\* Sabotage only: the completion callback fires twice. Guarded by a
\* FALSE operator so only the cfg override enables it.
DoublePush ==
    /\ mode = "complete"
    /\ DoublePushGuard
    /\ pushed' = 2
    /\ UNCHANGED <<nextFile, mode>>

Init ==
    /\ mode = "run"
    /\ nextFile = 1
    /\ pushed = 0

Next ==
    \/ AnswerAsk
    \/ AbsorbRejectAndComplete
    \/ StrandOnReject
    \/ CompleteNormally
    \/ DoublePush

Spec == Init /\ [][Next]_vars
====
