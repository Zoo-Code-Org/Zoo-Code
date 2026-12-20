\* Models FileChangesPanel expansion during chat refresh and task switches.
\* Expect streaming to keep a row open without starting another file read.
\* Cost: one row, two visits, and a delayed reply from the first visit.
\* TLC: Five normal states. The reset, repeated-read and stale-reply faults fail.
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
Switch == event \in {"open", "refresh"} /\ event' = "switch" /\ expanded' = FALSE /\ visit' = 2
          /\ UNCHANGED <<requests, displayed>>
Reply == event = "switch" /\ event' = "reply"
         /\ displayed' = (IF CanAccept(visit, 1) THEN 1 ELSE 0) /\ UNCHANGED <<expanded, requests, visit>>
Next == Expand \/ Refresh \/ Switch \/ Reply
Spec == Init /\ [][Next]_vars
RefreshKeepsOpen == event = "refresh" => expanded
NoStreamingRead == event = "refresh" => requests = 1
SwitchClearsRows == event \in {"switch", "reply"} => ~expanded
NoStaleReply == displayed = 0
====
