---- MODULE WebviewAskIdentity ----
\* Sources: ChatView askResponse and webviewMessageHandler image preparation.
\* Sink: Task.ask response slot. A stale reply must not settle another ask.
\* Expected: same-Task next ask and task switch expose the unbound reply bug.
\* Cost: one safe and three fault runs, under five seconds with TLC 2.19.
\* Findings: task and ask fences stop wrong delivery; retained drafts stop loss.
\* The safe run checked 224 states. All three faults broke an invariant.
\* check.sh returned unknown with this older TLC jar; direct TLC runs passed.
\* The model checks order, not production code. It does not model internal auto
\* decisions, public API replies, the image parser, or task-scoped draft UI.
\* Review ratchet: 0 covered, 1 added, 6 gaps from UI, CI, and queue review.
\* #3025 review 6499615050 added Supersede. Queue approval provenance is a
\* gap because this model has no queued-message consumer.
EXTENDS TLC

VARIABLES currentTask, currentAsk, pending, submitted, submittedTask,
          submittedAsk, submittedText, outcome, wrongDelivery, lostText

vars == <<currentTask, currentAsk, pending, submitted, submittedTask,
          submittedAsk, submittedText, outcome, wrongDelivery, lostText>>

Init ==
    /\ currentTask = "A"
    /\ currentAsk = "P"
    /\ pending = TRUE
    /\ submitted = FALSE
    /\ submittedTask = "none"
    /\ submittedAsk = "none"
    /\ submittedText \in BOOLEAN
    /\ outcome = "none"
    /\ wrongDelivery = FALSE
    /\ lostText = FALSE

Submit ==
    /\ ~submitted
    /\ outcome = "none"
    /\ submitted' = TRUE
    /\ submittedTask' = currentTask
    /\ submittedAsk' = currentAsk
    /\ UNCHANGED <<currentTask, currentAsk, pending, submittedText,
                  outcome, wrongDelivery, lostText>>

SwitchTask ==
    /\ currentTask = "A"
    /\ currentTask' = "B"
    /\ currentAsk' = "P"
    /\ pending' = TRUE
    /\ UNCHANGED <<submitted, submittedTask, submittedAsk, submittedText,
                  outcome, wrongDelivery, lostText>>

NextAsk ==
    /\ currentAsk = "P"
    /\ currentAsk' = "Q"
    /\ pending' = TRUE
    /\ UNCHANGED <<currentTask, submitted, submittedTask, submittedAsk,
                  submittedText, outcome, wrongDelivery, lostText>>

Supersede ==
    /\ currentAsk = "P"
    /\ currentAsk' = "none"
    /\ UNCHANGED <<currentTask, pending, submitted, submittedTask,
                  submittedAsk, submittedText, outcome, wrongDelivery, lostText>>

Settle ==
    /\ pending
    /\ pending' = FALSE
    /\ UNCHANGED <<currentTask, currentAsk, submitted, submittedTask,
                  submittedAsk, submittedText, outcome, wrongDelivery, lostText>>

NoWrongDelivery == ~wrongDelivery
NoLostText == ~lostText
====
