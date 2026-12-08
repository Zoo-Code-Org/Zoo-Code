---- MODULE McpLoadScope ----
\* Source: buildNativeToolsArrayWithRestrictions and McpToolSelection.initialize. Sink: Task.loadMcpTools.
\* Failure: after an ungated build, a load returns a tool that the current mode or tool policy hides.
\* Invariant: LoadInScope. Each tool that a load returns is in the scope of the newest build.
\* Oracle: the ranker returns any subset of the scope that the load gets. Settings can turn the gate off.
\* Review: PR 2777 thread 4779687997. 0 covered, 1 added, 0 gap.
\* Expect: Cached, the code before this fix, fails. Fixed gives an empty load scope after an ungated build.
\* Not modeled: condensation. load returns undefined until the next gated build.
\* First result: Fixed held in 28 states. Cached failed in 57 states.
\* Trace (Cached): a gated build with scope {1, 2}, an ungated build with scope {}, a load returns 1.
\* Replay: on the unfixed code, 4 of 4 ungated-build cases in build-tools-dynamic-load.integration.spec.ts fail.
\*   The load returns mcp--catalog--slack_send after the scope drops to the threshold or the policy disables MCP.
\* Findings: the review defect reproduces. A gated build always sets the scope, so only an ungated build is stale.
\* Simplified: the load result was derived from the cached scope. The threshold changed no verdict.
\*   The code reads McpToolStatusTracker. Its null value already marks an ungated newest build.
\* Review round 2: PR 2777 thread 4834787109. 0 covered, 1 added, 0 gap. Added: a load is not atomic.
\*   An ungated build can end between the status check and the commit. A gated build cannot, because
\*   initialize waits for the load in McpToolSelection.serialize.
\* Expect: Start, which checks the status only before the load, fails. Fixed checks at the commit and holds.
\* Result: Fixed holds in 40 states. Cached and Start fail. The Start trace is the review trace: a gated
\*   build, a load starts, an ungated build, the load commits a hidden tool.
\* Replay: with a blocked ranker, 2 of 2 overlap cases fail on the start-only code.
\* Fix: McpToolSelection.load checks the gate with the epoch, before the commit and before the return.
\*   The start check in Task.loadMcpTools is removed, because the commit check covers it.
\* Simplified: the scope that a load holds always equals cached. A gated build waits for the load, and
\*   an ungated build keeps cached. So loading is a flag. Fixed still holds in 40 states.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.
\* Review round 3: PR 2777 thread 4835136063. 0 covered, 1 added, 0 gap.
\* Failure: a load that a cancellation interrupts still attaches and saves tools.
\* Invariant: LoadNotCancelled. A load commits only when no cancellation ran since the load started.
\* Source: requestAbort and requestDispose advance cancellationGeneration. Sink: the commit in McpToolSelection.load.
\* Added: Cancel, and StateRead for the getState await in Task.loadMcpTools before the load enters the selection.
\* Expect: NoCancel, the code before this fix, fails. Late, which reads the generation after getState, fails.
\* Found: the first invariant read the generation that the code captured, so Late passed. A ghost fixed it.
\* Result: Fixed holds in 180 states. NoCancel fails in 149, Late in 167. Cached and Start still fail.
\*   The Late trace is the review trace: a load starts, a cancel during getState, the load commits.
\* Replay: 4 of 4 cancel cases fail on the unfixed code. With the generation read after getState,
\*   the 2 getState cases fail and the 2 rank cases pass, as the model predicts.
\* Fix: Task.loadMcpTools reads cancellationGeneration before getState and checks it in the load predicate.
EXTENDS Naturals

CONSTANTS Variant, Tools, MaxCancels

\* called: the generation when Task.loadMcpTools starts. captured: the generation that the code compares.
VARIABLES scope, cached, gated, loading, generation, called, captured, stage

vars == <<scope, cached, gated, loading, generation, called, captured, stage>>

Init ==
    /\ scope = {}
    /\ cached = {}
    /\ gated = FALSE
    /\ loading = FALSE
    /\ generation = 0
    /\ called = 0
    /\ captured = 0
    /\ stage = "idle"

Build ==
    \E s \in SUBSET Tools, g \in BOOLEAN :
        /\ g => ~loading
        /\ scope' = s
        /\ gated' = g
        /\ cached' = IF g THEN s ELSE cached
        /\ UNCHANGED <<loading, generation, called, captured, stage>>

\* Task.loadMcpTools starts and awaits getState. Late reads the generation after the await.
StateRead ==
    /\ stage = "idle"
    /\ stage' = "state"
    /\ called' = generation
    /\ captured' = generation
    /\ UNCHANGED <<scope, cached, gated, loading, generation>>

LoadStart ==
    /\ stage = "state"
    /\ ~loading
    /\ Variant = "Start" => gated
    /\ loading' = TRUE
    /\ stage' = "load"
    /\ captured' = IF Variant = "Late" THEN generation ELSE captured
    /\ UNCHANGED <<scope, cached, gated, generation, called>>

Cancel ==
    /\ generation < MaxCancels
    /\ generation' = generation + 1
    /\ UNCHANGED <<scope, cached, gated, loading, called, captured, stage>>

Live == Variant = "NoCancel" \/ captured = generation

Returned == IF (Variant # "Cached" /\ Variant # "Start" /\ ~gated) \/ ~Live THEN {} ELSE cached

LoadCommit ==
    /\ loading
    /\ loading' = FALSE
    /\ stage' = "idle"
    /\ UNCHANGED <<scope, cached, gated, generation, called, captured>>

Next == Build \/ StateRead \/ LoadStart \/ Cancel \/ LoadCommit

Spec == Init /\ [][Next]_vars

LoadInScope == [][LoadCommit => Returned \subseteq scope]_vars
LoadNotCancelled == [][LoadCommit /\ Returned # {} => called = generation]_vars
====
