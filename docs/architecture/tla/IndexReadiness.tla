\* Models manager recreation, orchestrator publication, and directory scan cleanup.
\* Expect superseded builds to lose publication rights. Expect unseen files to survive a capped scan.
\* Cost: two settings revisions and one file classification. Preparation time was not measured.
\* TLC checked 168 states. All three fault configs violated their invariants.
\* PR #2753 r4968578710: added 1 for starting and finishing separately.
\* Added 2 for stale owners and confirmed exclusions in capped scans. Covered 0. Gap 0.
---- MODULE IndexReadiness ----
EXTENDS Integers, FiniteSets
CONSTANT ForgetSettings, TrustIncompleteScan, PublishStale
VARIABLES enabled, revision, owner, pending, published, status, scan, deleted
vars == <<enabled, revision, owner, pending, published, status, scan, deleted>>

Init ==
    /\ enabled = FALSE
    /\ revision = 0
    /\ owner = -1
    /\ pending = {}
    /\ published = -1
    /\ status = "Standby"
    /\ scan = "pending"
    /\ deleted = FALSE

SaveSettings ==
    /\ revision < 2
    /\ revision' = revision + 1
    /\ published' = -1
    /\ status' = "Standby"
    /\ UNCHANGED <<enabled, owner, pending, scan, deleted>>

Enable ==
    /\ ~enabled
    /\ enabled' = TRUE
    /\ UNCHANGED <<revision, owner, pending, published, status, scan, deleted>>

BeginBuild ==
    LET selected == IF ForgetSettings THEN 0 ELSE revision IN
    /\ enabled /\ owner # selected
    /\ owner' = selected
    /\ pending' = pending \cup {selected}
    /\ UNCHANGED <<enabled, revision, published, status, scan, deleted>>

FinishBuild(job) ==
    /\ job \in pending
    /\ pending' = pending \ {job}
    /\ IF job = owner /\ (job = revision \/ ForgetSettings)
       THEN /\ published' = job /\ status' = "Indexed"
       ELSE /\ UNCHANGED published
            /\ status' = IF PublishStale THEN "Standby" ELSE status
    /\ UNCHANGED <<enabled, revision, owner, scan, deleted>>

Scan(observation) ==
    /\ scan = "pending"
    /\ scan' = observation
    /\ deleted' = (observation \in {"missing", "cappedExcluded"} \/ TrustIncompleteScan)
    /\ UNCHANGED <<enabled, revision, owner, pending, published, status>>

Next ==
    SaveSettings \/ Enable \/ BeginBuild \/ (\E job \in pending : FinishBuild(job)) \/
    (\E observed \in {"missing", "rulesUnavailable", "cappedUnseen", "cappedExcluded", "readFailed"} : Scan(observed))
Spec == Init /\ [][Next]_vars

StartUsesCurrentSettings == published = -1 \/ published = revision
OnlyConfirmedScanDeletes == deleted => scan \in {"missing", "cappedExcluded"}
RetiredBuildKeepsReadiness == published # -1 => status = "Indexed"
====
