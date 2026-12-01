---- MODULE McpToolSelectionLoadMC ----
\* Source: McpToolSelectionLifecycle Load. Sink: LoadReachable.
\* Domain: MaxAttached equals InitialK, so the first rank fills the cap. Turn 3 is outside the window.
\* Expect: Fixed holds. LoadCapped fails at the cap. LoadWindowed fails after the window.
\* Result: Fixed holds in 78 states. LoadCapped fails in 18 states and LoadWindowed in 44. No false alarm.
\* LoadAttached uses InitialK = 2, so one relevant tool stays unattached. It fails LoadAddsNew in 6 states.
\*   The trace attaches jira_1 and jira_2, and the load returns them again. Fixed on that domain holds in 90.
\* LoadCached uses SearchK = 1, so two loads must attach the two slack tools. It fails in 40 states.
\*   PR 2777 round 3 allows MaxLoads = 2 loads. Fixed now holds in 120 states.
EXTENDS McpToolSelectionLifecycleMC
====
