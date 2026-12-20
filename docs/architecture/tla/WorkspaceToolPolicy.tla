\* Models ExecuteCommandTool and ApplyPatchTool policy.
\* Expect actual-folder checks, source checks before reading, and no source edits on move refusal.
\* Cost: two root policies and one file move per trace. Policy results are oracles.
\* TLC: 24 states. The old directory, unchecked source and live preview faults fail.
---- MODULE WorkspaceToolPolicy ----
CONSTANT CommandAllowed(_, _), CanPrepare(_), MoveUsesEditor
VARIABLES phase, sourceAllowed, taskAllows, actualAllows, sourceEdited
vars == <<phase, sourceAllowed, taskAllows, actualAllows, sourceEdited>>
Init == /\ phase = "start" /\ sourceEdited = FALSE
        /\ sourceAllowed \in BOOLEAN /\ taskAllows \in BOOLEAN /\ actualAllows \in BOOLEAN
UseActualPolicy(taskPolicy, actualPolicy) == actualPolicy
UseSourcePolicy(allowed) == allowed
NoMoveEditor == FALSE
Command == phase = "start" /\ CommandAllowed(taskAllows, actualAllows)
           /\ phase' = "command" /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows, sourceEdited>>
Prepare == phase = "start" /\ CanPrepare(sourceAllowed)
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows, sourceEdited>>
AskMove == phase = "read" /\ phase' = "approval" /\ sourceEdited' = MoveUsesEditor
           /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows>>
DenyMove == phase = "approval" /\ phase' = "denied" /\ UNCHANGED <<sourceAllowed, taskAllows, actualAllows, sourceEdited>>
Next == Command \/ Prepare \/ AskMove \/ DenyMove
Spec == Init /\ [][Next]_vars
UseActualDirectory == phase = "command" => actualAllows
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~sourceEdited
====
