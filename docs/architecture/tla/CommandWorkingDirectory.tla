---- MODULE CommandWorkingDirectory ----
\* Source: ExecuteCommandTool resolves the requested command directory.
\* Sink: RooIgnoreController policy and terminal spawn use that directory.
\* Failure: policy checks a different directory from terminal execution.
\* Invariant: spawned commands use the directory checked by policy.
\* Expect: the base passes and the TaskRootPolicy fault fails.
\* Review ratchet: pending the current-main review of #3013.
\* Cost: one bounded model and two TLC runs.
\* Result: base 20 states pass; TaskRootPolicy violates SameDirectory.

CONSTANT TaskRootPolicy
VARIABLES physical, allowed, stage, policyDirectory, spawnDirectory
vars == <<physical, allowed, stage, policyDirectory, spawnDirectory>>

Init ==
    /\ physical \in {"task", "custom", "error"}
    /\ allowed \in BOOLEAN
    /\ stage = "start"
    /\ policyDirectory = "none"
    /\ spawnDirectory = "none"

Resolve ==
    /\ stage = "start"
    /\ stage' = IF physical = "error" THEN "rejected" ELSE "resolved"
    /\ UNCHANGED <<physical, allowed, policyDirectory, spawnDirectory>>

Check ==
    /\ stage = "resolved"
    /\ policyDirectory' = IF TaskRootPolicy THEN "task" ELSE physical
    /\ stage' = IF allowed THEN "checked" ELSE "rejected"
    /\ UNCHANGED <<physical, allowed, spawnDirectory>>

Approve ==
    /\ stage = "checked"
    /\ stage' = "approved"
    /\ UNCHANGED <<physical, allowed, policyDirectory, spawnDirectory>>

Spawn ==
    /\ stage = "approved"
    /\ stage' = "spawned"
    /\ spawnDirectory' = physical
    /\ UNCHANGED <<physical, allowed, policyDirectory>>

Next == Resolve \/ Check \/ Approve \/ Spawn
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ physical \in {"task", "custom", "error"}
    /\ allowed \in BOOLEAN
    /\ stage \in {"start", "resolved", "checked", "approved", "spawned", "rejected"}
    /\ policyDirectory \in {"none", "task", "custom"}
    /\ spawnDirectory \in {"none", "task", "custom"}
SameDirectory == stage = "spawned" => policyDirectory = spawnDirectory
BadDirectoryStops == physical = "error" => stage # "spawned"
DeniedOperandStops == ~allowed => stage # "spawned"
ApprovedCommandCanSpawn == stage = "approved" => ENABLED Spawn
====
