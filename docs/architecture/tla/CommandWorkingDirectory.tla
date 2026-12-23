---- MODULE CommandWorkingDirectory ----
\* Source: ExecuteCommandTool resolves a requested command directory.
\* Sink: RooIgnoreController checks operands before terminal execution.
\* Failure: policy checks the task root while the terminal reads an ignored file.
\* Invariants: an ignored physical directory stops; spawned policy paths match.
\* Expect: the base passes and the TaskRootPolicy fault leaks.
\* Review ratchet: #3013 Claude 49e47e53 found the first model vacuous.
\* Count: covered 0, added 1, gap 1. Shell syntax is checked in code tests.
\* Cost: five state variables and two TLC runs.
\* Result: base 28 states pass; the fault violates ProtectedTargetStops.

CONSTANT TaskRootPolicy
VARIABLES requestedDirectory, ignoredDirectory, stage, policyDirectory, spawnDirectory
vars == <<requestedDirectory, ignoredDirectory, stage, policyDirectory, spawnDirectory>>

PhysicalDirectory == IF requestedDirectory = "link" THEN "custom" ELSE requestedDirectory

Init ==
    /\ requestedDirectory \in {"task", "custom", "link", "error"}
    /\ ignoredDirectory \in {"task", "custom"}
    /\ stage = "start"
    /\ policyDirectory = "none"
    /\ spawnDirectory = "none"

Resolve ==
    /\ stage = "start"
    /\ stage' = IF requestedDirectory = "error" THEN "rejected" ELSE "resolved"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, policyDirectory, spawnDirectory>>

Check ==
    /\ stage = "resolved"
    /\ policyDirectory' = IF TaskRootPolicy THEN "task" ELSE PhysicalDirectory
    /\ stage' = IF policyDirectory' = ignoredDirectory THEN "rejected" ELSE "checked"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, spawnDirectory>>

Approve ==
    /\ stage = "checked"
    /\ stage' = "approved"
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, policyDirectory, spawnDirectory>>

Spawn ==
    /\ stage = "approved"
    /\ stage' = "spawned"
    /\ spawnDirectory' = PhysicalDirectory
    /\ UNCHANGED <<requestedDirectory, ignoredDirectory, policyDirectory>>

Next == Resolve \/ Check \/ Approve \/ Spawn
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ requestedDirectory \in {"task", "custom", "link", "error"}
    /\ ignoredDirectory \in {"task", "custom"}
    /\ stage \in {"start", "resolved", "checked", "approved", "spawned", "rejected"}
    /\ policyDirectory \in {"none", "task", "custom"}
    /\ spawnDirectory \in {"none", "task", "custom"}
ProtectedTargetStops == PhysicalDirectory = ignoredDirectory => stage # "spawned"
SameDirectory == stage = "spawned" => policyDirectory = spawnDirectory
BadDirectoryStops == requestedDirectory = "error" => stage # "spawned"
AllowedCommandCanAdvance == stage = "checked" => ENABLED Approve
====
