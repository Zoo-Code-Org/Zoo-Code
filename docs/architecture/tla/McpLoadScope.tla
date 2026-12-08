---- MODULE McpLoadScope ----
\* Source: buildNativeToolsArrayWithRestrictions and McpToolSelection.initialize. Sink: Task.loadMcpTools.
\* Failure: after an ungated build, a load returns a tool that the current mode or tool policy hides.
\* Invariant: LoadInScope. Each tool that a load can return is in the scope of the newest build.
\* Oracle: the ranker returns any subset of the scope that the load gets. Settings can turn the gate off.
\* Review: PR 2777 thread 4779687997. 0 covered, 1 added, 0 gap.
\* Expect: Cached, the code before this fix, fails. Fixed gives an empty load scope after an ungated build.
\* Not modeled: condensation. load returns undefined until the next gated build.
\* First result: Fixed held in 28 states. Cached failed in 57 states.
\* Trace (Cached): a gated build with scope {1, 2}, an ungated build with scope {}, a load returns 1.
\* Replay: on the unfixed code, 4 of 4 ungated-build cases in build-tools-dynamic-load.integration.spec.ts fail.
\*   The load returns mcp--catalog--slack_send after the scope drops to the threshold or the policy disables MCP.
\* Findings: the review defect reproduces. A gated build always sets the scope, so only an ungated build is stale.
\* Simplified: the load result was derived from the cached scope, so LoadInScope is a state invariant.
\*   The threshold changed no verdict, because settings can turn the gate off for any scope.
\*   The code reads McpToolStatusTracker. Its null value already marks an ungated newest build.
\* Result: Fixed holds and Cached fails. check.sh gives the state counts.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.
CONSTANTS Variant, Tools

VARIABLES scope, cached

vars == <<scope, cached>>

Init ==
    /\ scope = {}
    /\ cached = {}

Build ==
    \E s \in SUBSET Tools, gated \in BOOLEAN :
        /\ scope' = s
        /\ cached' = CASE gated -> s [] Variant = "Cached" -> cached [] OTHER -> {}

Spec == Init /\ [][Build]_vars

LoadInScope == cached \subseteq scope
====
