---- MODULE McpToolSelectionLoadMC ----
\* Source: McpToolSelectionLifecycle Load. Sink: LoadReachable.
\* Domain: MaxAttached equals InitialK, so the first rank fills the cap. Turn 3 is outside the window.
\* Expect: Fixed holds. LoadCapped fails at the cap. LoadWindowed fails after the window.
\* Result: Fixed holds in 78 states. LoadCapped fails in 18 states and LoadWindowed in 44. No false alarm.
\* LoadAttached uses InitialK = 2, so one relevant tool stays unattached. It fails LoadAddsNew in 6 states.
\*   The trace attaches jira_1 and jira_2, and the load returns them again. Fixed on that domain holds in 90.
\* LoadCached uses SearchK = 1, so two loads must attach the two slack tools. It fails in 40 states.
\*   PR 2777 round 3 allows MaxLoads = 2 loads. Fixed now holds in 120 states.
\* Review PR 2777 round 4: 0 covered, 0 added, 1 gap. Gap: mcp__my__server__search gets no priority
\*   for server my__server (thread 4747824497). The spec treats the ranker as an oracle.
\* Expect: null result. All 14 verdicts stay. A Bm25Ranker test for that server fails on the old code.
\* Result: as expected. 14 of 14 verdicts stay. The old ranker fails the mcp__my__server__search test.
\* Review PR 2777 round 5: 0 covered, 0 added, 2 gaps. Gap: a normalized name ties with the literal name
\*   (threads 4748045977, 4748045973). The spec treats the ranker as an oracle.
\* Expect: null result. All 14 verdicts stay. A Bm25Ranker test for each tie fails on the old code.
\* Result: as expected. 14 of 14 verdicts stay. The old ranker fails both literal-match tests.
EXTENDS McpToolSelectionLifecycleMC
====
