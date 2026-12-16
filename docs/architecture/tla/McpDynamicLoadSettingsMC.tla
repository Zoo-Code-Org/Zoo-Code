---- MODULE McpDynamicLoadSettingsMC ----
\* Checking domain for McpDynamicLoadSettings. The default 3 differs from each typed value.
EXTENDS McpDynamicLoadSettings

MCKeys == {"searchTurns", "initialK"}
MCMin == [k \in MCKeys |-> IF k = "searchTurns" THEN 0 ELSE 1]
MCDefault == [k \in MCKeys |-> 3]
\* -1 and 0 are the boundary values.
MCTyped == {Cleared, -1, 0, 1, 2}
====
