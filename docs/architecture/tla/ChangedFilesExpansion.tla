\* Models FileChangesPanel row visibility, snapshot requests and history changes.
\* Expect refresh to preserve expansion. Only a matching, live reply can display.
\* Cost: one row, two openings, two revisions, and one visible panel.
\* TLC checked 171 states. Each of the five fault controls violated its invariant.
\* The model found no additional defect. Component tests check the snapshot size bound.
---- MODULE ChangedFilesExpansion ----
EXTENDS Naturals
CONSTANT KeepOnRefresh, ReadOnRefresh, CanAccept(_, _), EvictOnChange
VARIABLES panel, open, issued, active, displayed, revision, source, event
vars == <<panel, open, issued, active, displayed, revision, source, event>>
Init == /\ panel = TRUE /\ open = FALSE /\ issued = 0 /\ active = 0 /\ displayed = 0
        /\ revision = 0 /\ source = 0 /\ event = "start"
Expand == /\ panel /\ ~open /\ issued < 2 /\ open' = TRUE /\ event' = "open"
          /\ issued' = issued + 1 /\ active' = issued + 1 /\ displayed' = 0
          /\ source' = revision /\ UNCHANGED <<panel, revision>>
Close == /\ open /\ open' = FALSE /\ active' = 0 /\ displayed' = 0 /\ event' = "close"
         /\ UNCHANGED <<panel, issued, revision, source>>
Refresh == /\ open /\ open' = KeepOnRefresh /\ event' = "refresh"
           /\ issued' = (IF ReadOnRefresh THEN issued + 1 ELSE issued)
           /\ UNCHANGED <<panel, active, displayed, revision, source>>
ChangeHistory == /\ revision' = 1 - revision /\ event' = "history"
                 /\ active' = (IF EvictOnChange THEN 0 ELSE active)
                 /\ displayed' = (IF EvictOnChange THEN 0 ELSE displayed)
                 /\ UNCHANGED <<panel, open, issued, source>>
Switch == /\ open /\ open' = FALSE /\ active' = 0 /\ displayed' = 0 /\ event' = "switch"
          /\ UNCHANGED <<panel, issued, revision, source>>
Reply(id) == /\ event' = (IF id = active THEN "current" ELSE "late")
             /\ displayed' = (IF CanAccept(active, id) THEN id ELSE displayed)
             /\ UNCHANGED <<panel, open, issued, active, revision, source>>
Hide == /\ panel /\ panel' = FALSE /\ active' = 0 /\ displayed' = 0 /\ event' = "hide"
        /\ UNCHANGED <<open, issued, revision, source>>
Show == /\ ~panel /\ panel' = TRUE /\ event' = "show"
        /\ issued' = (IF open /\ issued < 2 THEN issued + 1 ELSE issued)
        /\ active' = (IF issued' > issued THEN issued' ELSE 0)
        /\ source' = revision /\ displayed' = 0 /\ UNCHANGED <<open, revision>>
Next == Expand \/ Close \/ Hide \/ Show \/ Refresh \/ ChangeHistory \/ Switch \/ \E id \in 1..issued : Reply(id)
Spec == Init /\ [][Next]_vars
RefreshKeepsOpen == event = "refresh" => open
NoStreamingRead == issued <= 2 /\ (event = "refresh" /\ active > 0 => issued = active)
NoStaleReply == displayed = 0 \/ (panel /\ open /\ displayed = active)
ShowsCurrentReply == event = "current" => displayed = active
EvictsPastRevision == active = 0 \/ source = revision
====
