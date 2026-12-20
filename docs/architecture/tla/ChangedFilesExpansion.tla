\* Models FileChangesPanel expansion during chat refresh and task switches.
\* Expect streaming to keep a row open without starting another file read.
\* Cost: one row, two visits, and a delayed reply from the first visit.
\* TLC: The model checks delivery before and after a task switch.
---- MODULE ChangedFilesExpansion ----
EXTENDS Naturals
CONSTANT KeepOnRefresh, ReadOnRefresh, CanAccept(_, _)
VARIABLES event, expanded, requests, visit, displayed
vars == <<event, expanded, requests, visit, displayed>>
Init == /\ event = "start" /\ expanded = FALSE /\ requests = 0 /\ visit = 1 /\ displayed = 0
KeepRow == TRUE
OnlyOnOpen == FALSE
MatchVisit(current, reply) == current = reply
Expand == event = "start" /\ event' = "open" /\ expanded' = TRUE /\ requests' = 1 /\ UNCHANGED <<visit, displayed>>
Refresh == event = "open" /\ event' = "refresh" /\ expanded' = KeepOnRefresh
           /\ requests' = (IF ReadOnRefresh THEN 2 ELSE 1) /\ UNCHANGED <<visit, displayed>>
Switch == event \in {"open", "refresh", "delivered"} /\ event' = "switch"
          /\ expanded' = FALSE /\ visit' = 2 /\ displayed' = 0 /\ UNCHANGED requests
Reply == event \in {"open", "refresh", "switch"}
         /\ event' = (IF visit = 1 THEN "delivered" ELSE "late")
         /\ displayed' = (IF CanAccept(visit, 1) THEN 1 ELSE 0) /\ UNCHANGED <<expanded, requests, visit>>
Next == Expand \/ Refresh \/ Switch \/ Reply
Spec == Init /\ [][Next]_vars
RefreshKeepsOpen == event = "refresh" => expanded
NoStreamingRead == event = "refresh" => requests = 1
SwitchClearsRows == visit = 2 => ~expanded
NoStaleReply == visit = 2 => displayed = 0
ShowsCurrentReply == event = "delivered" => displayed = 1
====
