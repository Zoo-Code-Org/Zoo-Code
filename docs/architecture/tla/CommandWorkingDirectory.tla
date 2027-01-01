---- MODULE CommandWorkingDirectory ----
\* Source: ExecuteCommandTool resolves a requested command directory.
\* Sink: RooIgnoreController checks operands before terminal execution.
\* Failure: policy checks the task root while the terminal reads an ignored file.
\* Invariant: an ignored physical directory stops before terminal execution.
\* Expect: the base passes and the TaskRootPolicy fault leaks.
\* Review ratchet: #3013 review found a directory-independent policy model.
\* Count: covered 0, added 1, gap 1. Shell and link path rules need code tests.
\* Cost: four state variables and two TLC runs.
\* Result: base 28 states pass; the fault violates ProtectedTargetStops.

CONSTANT TaskRootPolicy
VARIABLES requestedDirectory, ignoredDirectory, stage, policyDirectory
vars == <<requestedDirectory, ignoredDirectory, stage, policyDirectory>>

PhysicalDirectory == IF requestedDirectory = "link" THEN "custom" ELSE requestedDirectory

Init ==
    /\ requestedDirectory \in {"task", "custom", "link", "error"}
    /\ ignoredDirectory \in {"task", "custom"}
    /\ stage = "start"
    /\ policyDirectory = "none"

Resolve ==
    /\ stage = "start"
    /\ stage' = IF requestedDirectory = "error" THEN "rejected" ELSE "resolved"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, policyDirectory>>

Check ==
    /\ stage = "resolved"
    /\ policyDirectory' = IF TaskRootPolicy THEN "task" ELSE PhysicalDirectory
    /\ stage' = IF policyDirectory' = ignoredDirectory THEN "rejected" ELSE "checked"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory>>

Approve ==
    /\ stage = "checked"
    /\ stage' = "approved"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, policyDirectory>>

Spawn ==
    /\ stage = "approved"
    /\ stage' = "spawned"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, policyDirectory>>

Next == Resolve \/ Check \/ Approve \/ Spawn
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ requestedDirectory \in {"task", "custom", "link", "error"}
    /\ ignoredDirectory \in {"task", "custom"}
    /\ stage \in {"start", "resolved", "checked", "approved", "spawned", "rejected"}
    /\ policyDirectory \in {"none", "task", "custom"}
ProtectedTargetStops == PhysicalDirectory = ignoredDirectory => stage # "spawned"
====
