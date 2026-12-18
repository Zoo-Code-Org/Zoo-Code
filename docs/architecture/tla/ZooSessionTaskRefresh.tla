---- MODULE ZooSessionTaskRefresh ----
(* Models Zoo sign-in and sign-out task refresh in ClineProvider and webviewMessageHandler.
   Source: ClineProvider.handleZooCodeCallback and the zooCodeSignOut handler.
   Sink: ClineProvider.updateZooTaskCredentials calls Task.updateApiConfiguration.
   Failure 1: delayed or failed profile I/O blocks the current task credential update.
   Failure 2: a deleted saved profile skips the current task credential update.
   Failure 3: the patch changes the task model, the profile name, or another provider.
   Invariants: ZooTaskCurrent, OtherProviderUntouched, TaskIdentityKept.
   ZooTaskCurrent also covers sign-out: clear the task credential before profile discovery.
   Expected before the run: the fixed config passes and each sabotage config fails.
   Cost: five TLC configs take about 5 seconds.
   Result: base passes (24 states). LatePatch fails ZooTaskCurrent (9 states).
   SkipDeleted fails ZooTaskCurrent (9 states). NoProviderGuard fails
   OtherProviderUntouched (13 states). FullSettingsReplay fails TaskIdentityKept (9 states).
   Findings: the model shows the three failure sentences. PatchAtStart is the only
   way ZooTaskCurrent holds with pending or failed profile I/O.
   Replay: the unit tests in ClineProvider and webviewMessageHandler cover the same cases.
   Review ratchet: 0 covered, 0 added, 0 gap.
*)
CONSTANTS PatchAtStart, GuardProvider, FullReplay, RequireProfile
VARIABLES provider, signingOut, hasProfile, ioPhase, taskCred, taskModel, taskProfile

vars == <<provider, signingOut, hasProfile, ioPhase, taskCred, taskModel, taskProfile>>

Init ==
    /\ provider \in {"zoo", "other"}
    /\ signingOut \in BOOLEAN
    /\ hasProfile \in BOOLEAN
    /\ ioPhase = "idle"
    /\ taskCred = "prior"
    /\ taskModel = "M0"
    /\ taskProfile = "P0"

TargetCred == IF signingOut THEN "none" ELSE "fresh"

PatchAllowed == (provider = "zoo" \/ ~GuardProvider) /\ (~RequireProfile \/ hasProfile)

\* The auth event starts. The fixed path patches the current Zoo task here.
StartEvent ==
    /\ ioPhase = "idle"
    /\ ioPhase' = "profiles"
    /\ taskCred' = IF PatchAtStart /\ PatchAllowed THEN TargetCred ELSE taskCred
    /\ taskModel' = IF PatchAtStart /\ PatchAllowed /\ FullReplay THEN "M1" ELSE taskModel
    /\ taskProfile' = IF PatchAtStart /\ PatchAllowed /\ FullReplay THEN "P1" ELSE taskProfile
    /\ UNCHANGED <<provider, signingOut, hasProfile>>

\* Saved-profile I/O completes after the event starts.
ProfileIO ==
    /\ ioPhase = "profiles"
    /\ ioPhase' = "done"
    /\ taskCred' = IF ~PatchAtStart /\ PatchAllowed THEN TargetCred ELSE taskCred
    /\ taskModel' = IF ~PatchAtStart /\ PatchAllowed /\ FullReplay THEN "M1" ELSE taskModel
    /\ taskProfile' = IF ~PatchAtStart /\ PatchAllowed /\ FullReplay THEN "P1" ELSE taskProfile
    /\ UNCHANGED <<provider, signingOut, hasProfile>>

\* Saved-profile I/O fails. The start-of-event patch is already done.
IOFail ==
    /\ ioPhase = "profiles"
    /\ ioPhase' = "done"
    /\ UNCHANGED <<provider, signingOut, hasProfile, taskCred, taskModel, taskProfile>>

Next == StartEvent \/ ProfileIO \/ IOFail

TypeOK ==
    /\ provider \in {"zoo", "other"}
    /\ signingOut \in BOOLEAN
    /\ hasProfile \in BOOLEAN
    /\ ioPhase \in {"idle", "profiles", "done"}
    /\ taskCred \in {"prior", "fresh", "none"}
    /\ taskModel \in {"M0", "M1"}
    /\ taskProfile \in {"P0", "P1"}

\* A Zoo task receives the current credential when the event starts.
ZooTaskCurrent == (ioPhase /= "idle" /\ provider = "zoo") => taskCred = TargetCred

\* A task on another provider keeps its settings and credential.
OtherProviderUntouched ==
    (ioPhase /= "idle" /\ provider /= "zoo")
        => /\ taskCred = "prior"
           /\ taskModel = "M0"
           /\ taskProfile = "P0"

\* The patch keeps the task model and the profile identity.
TaskIdentityKept == taskModel = "M0" /\ taskProfile = "P0"

Spec == Init /\ [][Next]_vars
====
