---- MODULE McpToolSelectionWindowOneMC ----
\* Source: the window-1 input. Sink: TopicReachable in McpToolSelectionLifecycle.
\* Failure: an initial-only window requires a tool for a later topic. Invariant: WindowReachable.
\* Review: PR 2323 discussion_r4729239711. 0 covered, 1 added, 0 gap.
\* Expect: the old antecedent fails after condensation. The fixed antecedent holds.
\* Oracle and domain: reuse McpToolSelectionLifecycleMC with SearchTurns = 1 and three turns.
\* Replay: the old antecedent fails in 39 states. Runtime tests confirm the initial-only window-1 behavior.
\* Result: the fixed window-1 config holds in 78 states. OldReachability still fails. Issue 579 added Load.
\* The bounded-history property and the condensation trace check both windows on production code.
\* Findings: the model property was too strong. The runtime needs no window change. No false alarm remains.
\* Cost: each config takes under 1 second. Agent time was not measured.
EXTENDS McpToolSelectionLifecycleMC
WindowReachable == IF Variant = "OldReachability"
                   THEN (phase = "model_ready" /\ InWindow /\ Cardinality(selection) < MaxAttached)
                        => RelevantTools \cap selection # {}
                   ELSE TopicReachable
====
