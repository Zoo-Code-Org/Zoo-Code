---- MODULE CodeIndexSettingsCommit ----
\* Source: webviewMessageHandler saves global settings and Qdrant secrets.
\* Sink: CodeIndexManagerRegistry managers and the failed-save response.
\* Failure: a later secret write fails after a committed change, but a manager
\* keeps the old configuration after the failure response.
\* Invariants: FailedSaveReconcilesManagers and NoOldCompatibleKeyAtNewHost.
\* Expected: legacy secret deletion can fail after the bound key is saved.
\* Review ratchet: PR #3051 comment 5039823573, one finding added.
\* Review added the failed compatible-key write after a base URL save.
\* Added one invariant and one sabotage config. Base passes in 18 states;
\* both sabotage configs fail in 16 and 13 states.
\* Replay: the handler test saves a bound key, rejects legacy cleanup, and
\* checks both managers. A rejected refresh checks the stop fallback.
\* Cost: one model, two sabotage configs, and two focused handler tests.
EXTENDS Naturals, TLC

CONSTANT RefreshAfterFailure, ProtectCompatibleKey
ASSUME RefreshAfterFailure \in BOOLEAN /\ ProtectCompatibleKey \in BOOLEAN

VARIABLES phase, committed, currentReady, siblingReady, responded,
          compatibleChanged, compatibleKeyCommitted, stopped
vars == <<phase, committed, currentReady, siblingReady, responded,
          compatibleChanged, compatibleKeyCommitted, stopped>>

Init ==
    /\ phase = "start"
    /\ committed = FALSE
    /\ currentReady = FALSE
    /\ siblingReady = FALSE
    /\ responded = FALSE
    /\ compatibleChanged \in BOOLEAN
    /\ compatibleKeyCommitted = FALSE
    /\ stopped = FALSE

CommitGlobal ==
    /\ phase = "start"
    /\ phase' = "global"
    /\ committed' = TRUE
    /\ UNCHANGED <<currentReady, siblingReady, responded,
                   compatibleChanged, compatibleKeyCommitted, stopped>>

CommitBoundKey ==
    /\ phase = "global"
    /\ phase' = "bound"
    /\ UNCHANGED <<committed, currentReady, siblingReady, responded,
                   compatibleChanged, compatibleKeyCommitted, stopped>>

CommitCompatibleKey ==
    /\ phase \in {"global", "bound"}
    /\ compatibleKeyCommitted' = TRUE
    /\ UNCHANGED <<phase, committed, currentReady, siblingReady,
                   responded, compatibleChanged, stopped>>

FailLaterWrite ==
    /\ phase \in {"global", "bound"}
    /\ phase' = "failed"
    /\ UNCHANGED <<committed, currentReady, siblingReady, responded,
                   compatibleChanged, compatibleKeyCommitted, stopped>>

ReportFailure ==
    /\ phase = "failed"
    /\ responded' = TRUE
    /\ phase' = "done"
    /\ stopped' = (compatibleChanged /\ ~compatibleKeyCommitted /\ ProtectCompatibleKey)
    /\ currentReady' = IF stopped' THEN FALSE ELSE RefreshAfterFailure
    /\ siblingReady' = IF stopped' THEN FALSE ELSE RefreshAfterFailure
    /\ UNCHANGED <<committed, compatibleChanged, compatibleKeyCommitted>>

Next == CommitGlobal \/ CommitBoundKey \/ CommitCompatibleKey \/
        FailLaterWrite \/ ReportFailure
Spec == Init /\ [][Next]_vars
FailedSaveReconcilesManagers ==
    (committed /\ responded) => stopped \/ (currentReady /\ siblingReady)
NoOldCompatibleKeyAtNewHost ==
    (responded /\ compatibleChanged /\ ~compatibleKeyCommitted) =>
        stopped /\ ~currentReady /\ ~siblingReady
====
