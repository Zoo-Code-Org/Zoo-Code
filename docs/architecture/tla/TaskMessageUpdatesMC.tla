---- MODULE TaskMessageUpdatesMC ----
\* Source: Task.addToClineMessages and Task.updateClineMessage. Sink: the webview row update.
\* Failure: a late update changes a newer row with the same timestamp.
\* PR 3183, discussion_r5051101716. Expect a message ID to select its original row.
\* The base passes. The timestamp-only fault updates the newer row after four states.
\* Cost: under one minute. The webview test sends a late update after both rows appear.
EXTENDS Naturals, Sequences
VARIABLES rows, target
Vars == <<rows, target>>
Init == rows = <<>> /\ target = 0
AppendRow == /\ Len(rows) < 2
             /\ rows' = Append(rows, [id |-> Len(rows) + 1, ts |-> 1])
             /\ UNCHANGED target
Match(id) == id
MatchTimestamp(id) == Len(rows)
Update == /\ Len(rows) = 2 /\ target = 0 /\ target' = Match(1) /\ UNCHANGED rows
Spec == Init /\ [][AppendRow \/ Update]_Vars
OriginalRowUpdated == target = 0 \/ target = 1
====
