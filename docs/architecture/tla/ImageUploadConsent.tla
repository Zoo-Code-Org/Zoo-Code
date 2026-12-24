---- MODULE ImageUploadConsent ----
\* PR #3025. Source: GenerateImageTool input_image; sink: OpenRouter image input.
\* Expect: queued consent, early reads, and changed bytes can reach the sink.
\* Cost: six configs, 72 safe states, 19-71 fault states.
\* Finding: a changed revision can upload when the final check is absent.
\* Review ratchet: PR #3025, covered 1 changed image, added 2 source rules, gap 1.
\* Model gap: revision and Windows device IDs are oracles; code tests check them.
EXTENDS TLC

CONSTANTS BlockQueued, BlockEarlyRead, CheckRevision, CheckIgnore, CheckRegular
VARIABLES phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes, uploaded

vars == <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes, uploaded>>

Init ==
    /\ phase = "waiting"
    /\ humanConsent \in BOOLEAN
    /\ queuedMessage \in BOOLEAN
    /\ changed = FALSE
    /\ ignoreAllowed \in BOOLEAN
    /\ regularFile \in BOOLEAN
    /\ approved = FALSE
    /\ readBytes = FALSE
    /\ uploaded = FALSE

Change ==
    /\ phase \in {"waiting", "approved", "read"}
    /\ ~changed
    /\ changed' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, ignoreAllowed, regularFile, approved, readBytes, uploaded>>

Grant ==
    /\ phase = "waiting"
    /\ phase' = "approved"
    /\ approved' = (humanConsent \/ (~BlockQueued /\ queuedMessage))
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, readBytes, uploaded>>

ReadAfterApproval ==
    /\ phase = "approved"
    /\ approved
    /\ (~CheckIgnore \/ ignoreAllowed)
    /\ (~CheckRegular \/ regularFile)
    /\ phase' = "read"
    /\ readBytes' = TRUE
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, uploaded>>

ReadBeforeApproval ==
    /\ phase = "waiting"
    /\ ~BlockEarlyRead
    /\ readBytes' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, uploaded>>

Publish ==
    /\ phase = "read"
    /\ phase' = "done"
    /\ uploaded' = (~CheckRevision \/ ~changed)
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes>>

Next == Change \/ Grant \/ ReadAfterApproval \/ ReadBeforeApproval \/ Publish
Spec == Init /\ [][Next]_vars

NoEarlyRead == ~(readBytes /\ ~approved)
NoQueuedUpload == ~(uploaded /\ ~humanConsent)
NoChangedUpload == ~(uploaded /\ changed)
NoIgnoredUpload == ~(uploaded /\ ~ignoreAllowed)
NoNonregularUpload == ~(uploaded /\ ~regularFile)
====
