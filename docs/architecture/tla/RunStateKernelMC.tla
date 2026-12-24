---- MODULE RunStateKernelMC ----
\* Model-checking settings for RunStateKernel. Source: Next. Sink: MCSpec and the TLC configs.
\* Failure: a model limit changes the shared transition rules. Keep limits here; the core has no finite cap.
\* Expected: 5160 states pass; 11 sabotage configs fail. Result: all match, with no new model bug.
\* Cost: about 20 seconds for all configs. PR 2244, discussion_r4633780176 is a file-layout gap.
\* Each override replaces one guard or effect. MCNext bounds successors; it does not add a production guard.
EXTENDS RunStateKernel

CONSTANTS MaxAsks, MaxGen
BoundedAskTimestamps == 1..MaxAsks
MCNext == Next /\ n' <= MaxAsks /\ gen' <= MaxGen
MCSpec == Init /\ [][MCNext]_vars

\* Reuse: an ask can carry the askTs of an earlier ask (issue 2365).
AskTsAny(t) == TRUE
\* ResumeResetsLatches: the first start clears the latches, as resumeAfterDelegation did before.
InitializedResetsLatches == abort' = FALSE /\ abandoned' = FALSE /\ disposed' = FALSE
StreamStartAnyPhase == TRUE
StreamEndResetsGen == 0
AskStartIgnoresAbort == phase = "running"
SettleAny(k) == TRUE
AcceptIgnoresTs(k) == phase = "running" /\ ~abort
AcceptIgnoresApproval(k) == phase = "running" /\ ~abort /\ lastComp = tsOf[k]
AcceptKeepsAsk == ask
ReasonOverwrites == TRUE
AbandonAnyTime == TRUE
DisposeKeepsAbort == abort

KeepCompletedPhase == "completed"

\* Source: Task.requestAbort and Task.requestAbandon. Sink: Task.abandoned.
\* Failure: a cancelled task is treated as abandoned before the latch is set.
\* Expect the latch reader to pass and the abort reader to fail after requestAbort(false).
\* Result: 5160 states pass. The abort reader fails after 5 states. No new model bug.
\* Cost: under 1 minute for all configs. Code replay: Task.run-shadow.spec.ts.
AbandonedRead == abandoned
AbandonedReadMatchesLatch == AbandonedRead = abandoned
ReadAbortAsAbandoned == abort

\* Source: Task.markInitialized and Task.markCompletionAccepted. Sink: Task.isInitialized.
\* Failure: an initialization reader reports false after the task completes.
\* Expect the phase reader to pass and the running-only reader to fail on completion.
\* Result: 5160 states pass. The running-only reader fails after 36 states. No new model bug.
\* Cost: under 1 minute for all configs. Code replay: Task.run-shadow.spec.ts.
\* PR 3173, discussion_r5021801380. Covered by InitializedReadMatchesPhase.
\* The Task property test changes phase directly to check the getter independently of the event path.
\* Counts: covered 1, added 0, gap 0. Findings about spec files: 0.
InitializedRead == phase # "uninitialized"
InitializedReadMatchesPhase == InitializedRead = (phase \in {"running", "completed"})
ReadOnlyRunning == phase = "running"

\* Review ratchet, PR 3172 round 1.
\* Added: discussion_r5009870143. A comparison to the same latch hides an independent mismatch.
\* Gap: discussion_r5009870136. A model cannot run the Task getter. The Task property test does.
\* Counts: covered 0, added 1, gap 1. Findings about spec files: 1.
\* Expect the independent comparison to pass and the same-latch comparison to fail.
\* Result: 5160 states pass. The same-latch fault fails in the initial state.
\* Cost: under 1 minute for all configs. The Task property checks 27 event sequences.
AbandonMismatch(expected) == expected # AbandonedRead
AbandonMismatchReports == \A expected \in BOOLEAN : AbandonMismatch(expected) = (expected # abandoned)
IgnoreAbandonMismatch(expected) == FALSE

\* PR 3172 follow-up. The comparison test checks both valid abandon paths with reporting enabled.
\* Covered: AbandonMismatchReports requires agreement when both values match.
\* Gap: discussion_r5020883529 asks for prerelease counts. TLC cannot query telemetry.
\* Counts: covered 1, added 0, gap 1. Findings about spec files: 0.

\* PR 3172 review on 4c4748c6ce. Covered: AbandonMismatchReports checks both values after abort.
\* The Task test starts with a rejected abandon, then exercises both abort inputs.
\* Counts: covered 1, added 0, gap 0. Findings about spec files: 0.

====
