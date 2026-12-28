---- MODULE RunStateWriteRoutingMC ----
\* Source: Task stream start, cleanup, and end. Sink: the kernel stream region.
\* Failure: the legacy cleanup flag changes and the kernel misses the event.
\* Failure: the early stream exit leaves the kernel stream live.
\* Expect the routed writes to agree. Expect both dropped events to fail.
\* Result: 2280 states pass. DropCleanup fails after 23 states. DropEnd fails after 24.
\* Cost: under 1 minute. The Task suite replays the relevant writes.
EXTENDS RunStateKernelMC

VARIABLE legacyStream

RoutingVars == <<vars, legacyStream>>
RoutingInit == Init /\ legacyStream = "none"

RoutingCleanup == StreamCleanupFinished
RoutingEnd == StreamEnded

RoutingNext ==
    /\ \/ StreamStarted /\ legacyStream' = "live"
       \/ legacyStream # "none" /\ RoutingCleanup /\ legacyStream' = "clean"
       \/ legacyStream # "none" /\ RoutingEnd /\ legacyStream' = "none"
       \/ NonStreamEvent /\ UNCHANGED legacyStream
    /\ n' <= MaxAsks /\ gen' <= MaxGen

RoutingSpec == RoutingInit /\ [][RoutingNext]_RoutingVars
StreamsAgree == legacyStream = stream
DropCleanup == UNCHANGED vars
DropEnd == UNCHANGED vars

====
