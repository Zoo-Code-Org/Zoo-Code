\* Models FileChangesPanel row expansion on chat refresh and task switch.
\* Expect a refreshed chat to keep open rows in its task visit.
\* Cost: one row and one refresh or switch after the first expansion.
\* TLC: Four normal states. Clearing expansion on refresh violates RefreshKeepsOpen.
---- MODULE ChangedFilesExpansion ----
CONSTANT KeepOnRefresh
VARIABLES event, expanded
vars == <<event, expanded>>
Init == event = "start" /\ expanded = FALSE
Expand == event = "start" /\ event' = "open" /\ expanded' = TRUE
Refresh == event = "open" /\ event' = "refresh" /\ expanded' = KeepOnRefresh
Switch == event \in {"open", "refresh"} /\ event' = "switch" /\ expanded' = FALSE
Next == Expand \/ Refresh \/ Switch
Spec == Init /\ [][Next]_vars
RefreshKeepsOpen == event = "refresh" => expanded
SwitchClearsRows == event = "switch" => ~expanded
====
