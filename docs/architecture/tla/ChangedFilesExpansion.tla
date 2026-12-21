\* Models FileChangesPanel row visibility, snapshot requests and history changes.
\* Expect refresh to preserve expansion. Only a matching, live reply can display.
\* A current edit or possible move target uses its recorded diff.
\* Cost: one row, two openings, two revisions, and two request positions.
\* TLC checked 497 states. All six fault controls violated their invariants.
\* Added 1 from PR #2724 review 6431813717. Component tests check the size limit.
---- MODULE ChangedFilesExpansion ----
EXTENDS Naturals
CONSTANT KeepOnRefresh, ReadOnRefresh, CanAccept(_, _), EvictOnChange, CanRead(_)
VARIABLES panel, open, issued, active, displayed, revision, source, event, olderEdit
vars == <<panel, open, issued, active, displayed, revision, source, event, olderEdit>>
Init == /\ panel = TRUE /\ open = FALSE /\ issued = 0 /\ active = 0 /\ displayed = 0
        /\ revision = 0 /\ source = 0 /\ event = "start" /\ olderEdit = TRUE
Expand == /\ panel /\ ~open /\ issued < 2 /\ open' = TRUE /\ event' = "open"
          /\ issued' = IF CanRead(olderEdit) THEN issued + 1 ELSE issued
          /\ active' = (IF issued' > issued THEN issued' ELSE 0) /\ displayed' = 0
          /\ source' = revision /\ UNCHANGED <<panel, revision, olderEdit>>
Close == /\ open /\ open' = FALSE /\ active' = 0 /\ displayed' = 0 /\ event' = "close"
         /\ UNCHANGED <<panel, issued, revision, source, olderEdit>>
Refresh == /\ open /\ open' = KeepOnRefresh /\ event' = "refresh"
           /\ issued' = (IF ReadOnRefresh THEN issued + 1 ELSE issued)
           /\ UNCHANGED <<panel, active, displayed, revision, source, olderEdit>>
ChangeHistory == /\ revision' = 1 - revision /\ event' = "history"
                 /\ active' = (IF EvictOnChange THEN 0 ELSE active)
                 /\ displayed' = (IF EvictOnChange THEN 0 ELSE displayed)
                 /\ UNCHANGED <<panel, open, issued, source, olderEdit>>
Switch == /\ open /\ open' = FALSE /\ active' = 0 /\ displayed' = 0 /\ event' = "switch"
          /\ UNCHANGED <<panel, issued, revision, source, olderEdit>>
Reply(id) == /\ event' = (IF id = active THEN "current" ELSE "late")
             /\ displayed' = (IF CanAccept(active, id) THEN id ELSE displayed)
             /\ UNCHANGED <<panel, open, issued, active, revision, source, olderEdit>>
Hide == /\ panel /\ panel' = FALSE /\ active' = 0 /\ displayed' = 0 /\ event' = "hide"
        /\ UNCHANGED <<open, issued, revision, source, olderEdit>>
Show == /\ ~panel /\ panel' = TRUE /\ event' = "show"
        /\ issued' = (IF open /\ issued < 2 /\ CanRead(olderEdit) THEN issued + 1 ELSE issued)
        /\ active' = (IF issued' > issued THEN issued' ELSE 0)
        /\ source' = revision /\ displayed' = 0 /\ UNCHANGED <<open, revision, olderEdit>>
ChangeRequestBoundary == /\ olderEdit' = ~olderEdit /\ active' = 0 /\ displayed' = 0
                         /\ event' = "boundary" /\ UNCHANGED <<panel, open, issued, revision, source>>
Next == ChangeRequestBoundary \/ Expand \/ Close \/ Hide \/ Show \/ Refresh \/ ChangeHistory \/ Switch \/ \E id \in 1..issued : Reply(id)
Spec == Init /\ [][Next]_vars
RefreshKeepsOpen == event = "refresh" => open
NoStreamingRead == issued <= 2 /\ (event = "refresh" /\ active > 0 => issued = active)
NoStaleReply == displayed = 0 \/ (panel /\ open /\ displayed = active)
ShowsCurrentReply == event = "current" => displayed = active
EvictsPastRevision == active = 0 \/ source = revision
NoCurrentRequestSnapshot == ~olderEdit => (active = 0 /\ displayed = 0)
====
