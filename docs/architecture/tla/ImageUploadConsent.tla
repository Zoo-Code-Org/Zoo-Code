---- MODULE ImageUploadConsent ----
\* PR #3025. Source: GenerateImageTool input_image; sink: OpenRouter image input.
\* Expect: queued consent, early reads, and changed bytes can reach the sink.
\* Cost: five configs, 40 safe states, 11-39 fault states.
\* Finding: a changed revision can upload when the final check is absent.
\* Review ratchet: PR #3025, covered 1 changed image, added 1 ignore rule, gap 1.
\* Model gap: revision and Windows device IDs are oracles; code tests check them.
EXTENDS TLC

CONSTANTS BlockQueued, BlockEarlyRead, CheckRevision, CheckIgnore
VARIABLES phase, humanConsent, queuedMessage, changed, ignoreAllowed, approved, readBytes, uploaded

vars == <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, approved, readBytes, uploaded>>

Init ==
    /\ phase = "waiting"
    /\ humanConsent \in BOOLEAN
    /\ queuedMessage \in BOOLEAN
    /\ changed = FALSE
    /\ ignoreAllowed \in BOOLEAN
    /\ approved = FALSE
    /\ readBytes = FALSE
    /\ uploaded = FALSE

Change ==
    /\ phase \in {"waiting", "approved", "read"}
    /\ ~changed
    /\ changed' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, ignoreAllowed, approved, readBytes, uploaded>>

Grant ==
    /\ phase = "waiting"
    /\ phase' = "approved"
    /\ approved' = (humanConsent \/ (~BlockQueued /\ queuedMessage))
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, readBytes, uploaded>>

ReadAfterApproval ==
    /\ phase = "approved"
    /\ approved
    /\ (~CheckIgnore \/ ignoreAllowed)
    /\ phase' = "read"
    /\ readBytes' = TRUE
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, approved, uploaded>>

ReadBeforeApproval ==
    /\ phase = "waiting"
    /\ ~BlockEarlyRead
    /\ readBytes' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, approved, uploaded>>

Publish ==
    /\ phase = "read"
    /\ phase' = "done"
    /\ uploaded' = (~CheckRevision \/ ~changed)
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, approved, readBytes>>

Next == Change \/ Grant \/ ReadAfterApproval \/ ReadBeforeApproval \/ Publish
Spec == Init /\ [][Next]_vars

NoEarlyRead == ~(readBytes /\ ~approved)
NoQueuedUpload == ~(uploaded /\ ~humanConsent)
NoChangedUpload == ~(uploaded /\ changed)
NoIgnoredUpload == ~(uploaded /\ ~ignoreAllowed)
====
