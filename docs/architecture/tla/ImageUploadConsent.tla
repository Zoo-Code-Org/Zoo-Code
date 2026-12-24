---- MODULE ImageUploadConsent ----
\* PR #3025. Source: GenerateImageTool input_image; sink: OpenRouter image input.
\* Expect: queued consent, early reads, and changed bytes can reach the sink.
\* Cost: seven configs, 140 safe states, 20-139 fault states.
\* Finding: changed bytes or a cancelled task can upload without final guards.
\* Review ratchet: PR #3025, covered 2 consent cases, added 3 source rules, gap 2.
\* CodeRabbit #5041429503: cancellation during a read must stop upload.
\* CodeRabbit #6490334853: linked output writes need separate destination checks.
\* Direct consent blocks that auto-approval path; output links remain gap #2344.
\* Model gap: revision and Windows device IDs are oracles; code tests check them.
EXTENDS TLC

CONSTANTS BlockQueued, BlockEarlyRead, CheckRevision, CheckIgnore, CheckRegular, BlockCancelled
VARIABLES phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes, cancelled, uploaded

vars == <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes, cancelled, uploaded>>

Init ==
    /\ phase = "waiting"
    /\ humanConsent \in BOOLEAN
    /\ queuedMessage \in BOOLEAN
    /\ changed = FALSE
    /\ ignoreAllowed \in BOOLEAN
    /\ regularFile \in BOOLEAN
    /\ approved = FALSE
    /\ readBytes = FALSE
    /\ cancelled = FALSE
    /\ uploaded = FALSE

Change ==
    /\ phase \in {"waiting", "approved", "read"}
    /\ ~changed
    /\ changed' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, ignoreAllowed, regularFile, approved, readBytes, cancelled, uploaded>>

Cancel ==
    /\ phase \in {"waiting", "approved", "read"}
    /\ ~cancelled
    /\ cancelled' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes, uploaded>>

Grant ==
    /\ phase = "waiting"
    /\ phase' = "approved"
    /\ approved' = (humanConsent \/ (~BlockQueued /\ queuedMessage))
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, readBytes, cancelled, uploaded>>

ReadAfterApproval ==
    /\ phase = "approved"
    /\ approved
    /\ (~CheckIgnore \/ ignoreAllowed)
    /\ (~CheckRegular \/ regularFile)
    /\ phase' = "read"
    /\ readBytes' = TRUE
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, cancelled, uploaded>>

ReadBeforeApproval ==
    /\ phase = "waiting"
    /\ ~BlockEarlyRead
    /\ readBytes' = TRUE
    /\ UNCHANGED <<phase, humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, cancelled, uploaded>>

Publish ==
    /\ phase = "read"
    /\ phase' = "done"
    /\ uploaded' = (~CheckRevision \/ ~changed) /\ (~BlockCancelled \/ ~cancelled)
    /\ UNCHANGED <<humanConsent, queuedMessage, changed, ignoreAllowed, regularFile, approved, readBytes, cancelled>>

Next == Change \/ Cancel \/ Grant \/ ReadAfterApproval \/ ReadBeforeApproval \/ Publish
Spec == Init /\ [][Next]_vars

NoEarlyRead == ~(readBytes /\ ~approved)
NoQueuedUpload == ~(uploaded /\ ~humanConsent)
NoChangedUpload == ~(uploaded /\ changed)
NoIgnoredUpload == ~(uploaded /\ ~ignoreAllowed)
NoNonregularUpload == ~(uploaded /\ ~regularFile)
NoCancelledUpload == ~(uploaded /\ cancelled)
====
