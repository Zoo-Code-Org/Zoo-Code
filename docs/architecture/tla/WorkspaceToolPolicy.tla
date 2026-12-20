\* Models ExecuteCommandTool's working directory and ApplyPatchTool's access gates.
\* Expect the chosen folder to govern command reads, and rejected moves to release their preview.
\* Cost: two root policies and one single-file patch per trace. Policy results are oracles.
\* TLC: 24 states. Fault controls fail UseActualDirectory, NoRejectedPreview, and ValidateBeforeRead.
---- MODULE WorkspaceToolPolicy ----
CONSTANT Mode
VARIABLES phase, sourceAllowed, taskAllows, actualAllows, preview
vars == <<phase, sourceAllowed, taskAllows, actualAllows, preview>>
Init == /\ phase = "start" /\ preview = FALSE
        /\ sourceAllowed \in BOOLEAN /\ taskAllows \in BOOLEAN /\ actualAllows \in BOOLEAN
Command == phase = "start" /\ (IF Mode = "cmd-task-dir" THEN taskAllows ELSE actualAllows)
           /\ phase' = "command" /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows, preview>>
Prepare == phase = "start" /\ (sourceAllowed \/ Mode = "unchecked-source")
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows, preview>>
Open == phase = "read" /\ phase' = "preview" /\ preview' = TRUE
        /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows>>
DenyMove == phase = "preview" /\ phase' = "denied" /\ preview' = (Mode = "dirty-preview")
            /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows>>
Next == Command \/ Prepare \/ Open \/ DenyMove
Spec == Init /\ [][Next]_vars
UseActualDirectory == phase = "command" => actualAllows
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~preview
====
