---- MODULE RunStateStreamReadsMC ----
\* Source: stream start, cleanup, end, and abandon. Sink: ClineProvider.cancelTask.
\* Failure: abandonment hides an open stream from the cancel wait.
\* Failure: cleanup from a previous stream lets the cancel wait exit for a new stream.
\* Review ratchet, PR 3174 round 1.
\* Added: discussion_r5009882162. The event witness records stream state before a reader checks it.
\* Added: discussion_r5009882168. A past-cleanup bit makes the cleanup replay reachable only after cleanup.
\* Gap: discussion_r5009882151. TLC cannot call TypeScript readers. runState.spec.ts replays both predicates.
\* Counts: covered 0, added 2, gap 1. Findings about spec files: 3.
\* Expect the independent witness to pass and each faulty reader to fail.
\* Result: 7410 states pass. The visibility fault fails after 30 states and the cleanup fault after 152.
\* Cost: under 1 minute for both model suites. No new model bug.
\* Review ratchet, PR 3174 round 2, discussion_r5009987210.
\* Added: abortStream is awaited in the request loop. A cleanup report belongs to that stream.
\* A report from an older source violates the cleanup rule if the producer allows it.
\* Gap: the kernel event has no generation. Issue 1804 must preserve the producer order.
\* Counts: covered 0, added 1, gap 1. Findings about spec files: 1.
\* Expect the current producer rule to pass and the late producer fault to fail.
\* Result: 7410 states pass. The late producer fault fails after 182 states.
\* Cost: under 1 minute for both model suites. The reducer test checks cleanup after the second start.
EXTENDS RunStateKernelMC

VARIABLES expectedStream, sawCleanup
streamVars == <<vars, expectedStream, sawCleanup>>
StreamMCInit == Init /\ expectedStream = "none" /\ sawCleanup = FALSE
CleanupSourceAllowed(source) == source = gen
AllowOldCleanupSource(source) == TRUE
ReportCleanup(source) ==
    /\ CleanupSourceAllowed(source)
    /\ StreamCleanupFinished
    /\ expectedStream' = IF source = gen THEN "clean" ELSE expectedStream
    /\ sawCleanup' = TRUE

StreamMCNext ==
    /\ \/ StreamStarted /\ expectedStream' = "live" /\ UNCHANGED sawCleanup
       \/ \E source \in 1..gen : ReportCleanup(source)
       \/ StreamEnded /\ expectedStream' = "none" /\ UNCHANGED sawCleanup
       \/ NonStreamNext /\ UNCHANGED <<expectedStream, sawCleanup>>
    /\ n' <= MaxAsks /\ gen' <= MaxGen
StreamMCSpec == StreamMCInit /\ [][StreamMCNext]_streamVars

StreamingRead == stream \in {"live", "clean"}
CleanupRead == stream = "clean"
OpenStreamVisible == StreamingRead = (expectedStream # "none")
CleanupBelongsToOpenStream == CleanupRead = (expectedStream = "clean")
HideAbandonedStream == (stream # "none") /\ ~abandoned
UseOldCleanup == (stream = "clean") \/ (stream = "live" /\ gen > 1 /\ sawCleanup)

====
