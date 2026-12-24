---- MODULE ImageUploadConsent ----
\* PR #3025. Source: GenerateImageTool input_image; sink: OpenRouter image input.
\* Expect: queued consent, early reads, and changed bytes can reach the sink.
\* Cost: four configs, 24 safe states, 7-23 fault states.
\* Finding: a changed revision can upload when the final check is absent.
\* Review ratchet: PR #3025, covered 1 changed image, added 0, gap 1.
\* Model gap: revision and Windows device IDs are oracles; code tests check them.
EXTENDS TLC

CONSTANTS BlockQueued, BlockEarlyRead, CheckRevision
VARIABLES phase, humanConsent, queuedMessage, changed, approved, readBytes, uploaded

vars == <<phase, humanConsent, queuedMessage, changed, approved, readBytes, uploaded>>

Init ==
    /\ phase = "waiting"
    /\ humanConsent \in BOOLEAN
    /\ queuedMessage \in BOOLEAN
    /\ changed = FALSE
    /\ approved = FALSE
    /\ readBytes = FALSE
    /\ uploaded = FALSE

Change ==
    /\ phase \in {"waiting", "approved", "read"}
    /\ ~changed
    /\ changed' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, approved, readBytes, uploaded>>

Grant ==
    /\ phase = "waiting"
    /\ phase' = "approved"
    /\ approved' = (humanConsent \/ (~BlockQueued /\ queuedMessage))
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, readBytes, uploaded>>

ReadAfterApproval ==
    /\ phase = "approved"
    /\ approved
    /\ phase' = "read"
    /\ readBytes' = TRUE
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, approved, uploaded>>

ReadBeforeApproval ==
    /\ phase = "waiting"
    /\ ~BlockEarlyRead
    /\ readBytes' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, changed, approved, uploaded>>

Publish ==
    /\ phase = "read"
    /\ phase' = "done"
    /\ uploaded' = (~CheckRevision \/ ~changed)
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, approved, readBytes>>

Next == Change \/ Grant \/ ReadAfterApproval \/ ReadBeforeApproval \/ Publish
Spec == Init /\ [][Next]_vars

NoEarlyRead == ~(readBytes /\ ~approved)
NoQueuedUpload == ~(uploaded /\ ~humanConsent)
NoChangedUpload == ~(uploaded /\ changed)
====
