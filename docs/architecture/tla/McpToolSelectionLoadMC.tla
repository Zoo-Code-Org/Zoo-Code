---- MODULE McpToolSelectionLoadMC ----
\* Source: McpToolSelectionLifecycle Load. Sink: LoadReachable.
\* Domain: MaxAttached equals InitialK, so the first rank fills the cap. Turn 3 is outside the window.
\* Expect: Fixed holds. LoadCapped fails at the cap. LoadWindowed fails after the window.
\* Result: Fixed holds in 78 states. LoadCapped fails in 18 states and LoadWindowed in 44. No false alarm.
EXTENDS McpToolSelectionLifecycleMC
====
