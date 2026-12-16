---- MODULE QueuedAskApproval ----
\* Models the queued-message drain of Task.ask in src/core/task/Task.ts.
\* Source: a user message in the queue (MessageQueueService) and the ask type (ClineAsk).
\* Sink: handleWebviewAskResponse, reached via handleQueuedAskResponse (the drain) and approveAsk (a user click).
\* Failure (#1574): a queued message answers a command ask with yesButtonClicked, so a command the policy did not approve runs without a user click.
\* Invariant: NoQueueApprovalWithoutPolicy and NoQueueApprovalWithoutFreshPolicy.
\* A command ask that the queue resolved requires the ask-time policy approve and the consume-site re-check approve.
\* Tool and use_mcp_server asks keep their existing queued approve-with-feedback semantics; the model pins them as allowed, so the invariants are scoped to command asks. Widening the gate to those types is a maintainer decision (PR for #1574).
\* Phases: pending -> decided. Generic queued text has no transition into decided for a command ask the policy did not approve.
\* Variants are in QueuedAskApprovalMC.tla. Unfixed is the pre-fix logic. NoAskTimeGate and NoRecheck each leave out one gate conjunct.
\* Expect before the run: Unfixed violates NoQueueApprovalWithoutPolicy with the #1574 counterexample: a command ask, no policy approve, resolved by the queue.
\* Replay: the Unfixed counterexample matches the issue repro: a queued "don't do that" approves an unallowlisted command.
\* Tests: src/core/task/__tests__/ask-queued-message-drain.spec.ts and ask-auto-deny.spec.ts pin the pending contract and the preserved approve-with-feedback consume. Property test: src/core/task/__tests__/ask-queued-approval-property.spec.ts enumerates the same gate table on the real Task.ask code.
\* Not modeled: the queue service, the per-turn latch, timeouts, denial detail, supersession, isProtected, and the blanket-deny guard. isProtected is a separate claim blocker in Task.ask (a protected ask never claims); the blanket-deny guard is a second conjunct of the claim gate whose engage/disengage flips are already covered by askAutoApprovalApproved's engaged value here. The policy decisions are oracles; TLC tries both values.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Result (fixed-model run): base holds in 144 states. Unfixed (73 states) and NoAskTimeGate (75) violate NoQueueApprovalWithoutPolicy. NoRecheck (77) violates NoQueueApprovalWithoutFreshPolicy. BadReaders (17) violates ReadersAgreeWithGate. A re-run may report a different count.
\* Result (fixed code): the fixed-model run above is this commit's gate; the property test replays the invariant on the real code.
\* Ratchet (PR #2692 human-review round, edelauna 2026-12-16): covered 4 (4939608977 ask-time gate, 4939609027 fresh deny, 4939609056 drain re-check, 4939608985 blanket-engaged approve), added 2 (4939609092 reader model + invariants, 4939609085 property test), gap 13 (test-strength, cwd-forwarding, comment, scope, and UI-intent findings the model cannot express; see the PR threads). Arm removal (4939609092) and header fixes (4939609081, 4939609031) are spec hygiene, not ratchet counts.

EXTENDS Naturals

AskTypes == {"command", "tool", "mcp", "other"}   \* mcp is use_mcp_server

VARIABLES
    askType,          \* the ClineAsk type of the pending ask
    queued,           \* TRUE when a user message sits in the queue
    askTimeApproves,  \* ask-time checkAutoApproval decision (oracle)
    freshApproves,    \* consume-site re-check decision under fresh state (oracle)
    phase,            \* pending, decided
    decidedBy,        \* none, policy, user, queue
    askAutoApprovalApproved,  \* the real ask()'s resolved approval for this ask: approve, ask, or deny
    queueClaimAllowed         \* the real claim gate's queueMayAnswerThisAsk value

vars == <<askType, queued, askTimeApproves, freshApproves, phase, decidedBy, askAutoApprovalApproved, queueClaimAllowed>>

Init ==
    /\ askType \in AskTypes
    /\ queued = FALSE
    /\ askTimeApproves \in BOOLEAN
    /\ freshApproves \in BOOLEAN
    /\ phase = "pending"
    /\ decidedBy = "none"
    /\ askAutoApprovalApproved = "ask"
    /\ queueClaimAllowed = FALSE

TypeOK ==
    /\ askType \in AskTypes
    /\ queued \in BOOLEAN
    /\ askTimeApproves \in BOOLEAN
    /\ freshApproves \in BOOLEAN
    /\ phase \in {"pending", "decided"}
    /\ decidedBy \in {"none", "policy", "user", "queue"}
    /\ askAutoApprovalApproved \in {"approve", "ask", "deny"}
    /\ queueClaimAllowed \in BOOLEAN

\* The fixed gate (#1574): a queued message may stand in for a command
\* approval only when the ask-time policy approves that command and the
\* consume-site re-check re-approves it under fresh state. Tool, mcp and
\* other asks keep their existing queued-feedback semantics.
QueueMayApprove(t, a, f) == t # "command" \/ (a /\ f)

\* The real ask()'s resolved approval, as a function of the ask type and the
\* two policy oracles (thread 4939609092, ratchet-added): a claimed queued
\* message forces "ask" and defers to the re-check; otherwise the ask-time
\* decision stands. freshApproves is the fresh-state COMMAND POLICY verdict
\* (approve vs ask/deny under fresh state, blanket-engage riding inside it),
\* so an unclaimed command the ask-time policy did not approve but the fresh
\* policy denies outright reads "deny" (the structured blanket denial the
\* no-queue path produces); any other unapproved command reads "ask".
RealApproval(t, a, f, claimed) ==
    IF claimed THEN "ask"
    ELSE IF t = "command" /\ a /\ f THEN "approve"
    ELSE IF t = "command" /\ ~f THEN "deny"
    ELSE "ask"

\* The real claim gate (queueMayAnswerThisAsk): tool, mcp, and other asks may
\* always be answered by a claimed queued message; a command ask may only
\* when the ask-time policy approves. The blanket-deny conjunct is not
\* modeled (see Not modeled); its engage value rides inside freshApproves.
RealClaimGate(t, a) == t # "command" \/ a

\* Source: the user sends a message while an ask is pending. The arrival
\* re-reads the claim gate and the resolved approval under the new queue
\* state, in the same step the message lands (the real gate re-reads the
\* snapshot when a message lands during the dwell).
QueueArrive ==
    /\ ~queued
    /\ queued' = TRUE
    /\ askAutoApprovalApproved' = RealApproval(askType, askTimeApproves, freshApproves, TRUE /\ RealClaimGate(askType, askTimeApproves))
    /\ queueClaimAllowed' = RealClaimGate(askType, askTimeApproves)
    /\ UNCHANGED <<askType, askTimeApproves, freshApproves, phase, decidedBy>>

\* Sink: the ask-time policy approve resolves the ask without the queue.
PolicyApprove ==
    /\ phase # "decided"
    /\ askTimeApproves
    /\ phase' = "decided"
    /\ decidedBy' = "policy"
    /\ UNCHANGED <<askType, queued, askTimeApproves, freshApproves, askAutoApprovalApproved, queueClaimAllowed>>

\* Sink: an explicit user click (approveAsk).
UserClick ==
    /\ phase # "decided"
    /\ phase' = "decided"
    /\ decidedBy' = "user"
    /\ UNCHANGED <<askType, queued, askTimeApproves, freshApproves, askAutoApprovalApproved, queueClaimAllowed>>

\* Sink: the drain consumes a claimed queued message as the ask response
\* (handleQueuedAskResponse -> handleWebviewAskResponse). The gate decides
\* whether the message may resolve this ask at all; blocked, the transition
\* does not exist and the message stays conversation input.
QueueResolve ==
    /\ queued
    /\ phase # "decided"
    /\ QueueMayApprove(askType, askTimeApproves, freshApproves)
    /\ phase' = "decided"
    /\ decidedBy' = "queue"
    /\ queued' = FALSE
    /\ UNCHANGED <<askType, askTimeApproves, freshApproves, askAutoApprovalApproved, queueClaimAllowed>>

\* The readers of the ask-time snapshot: the claim gate and the resolved
\* approval. Modeling them shows which combination of the two policy
\* oracles lets a claimed message decide the ask (thread 4939609092).
\* The gate is evaluated once per ask entry, so before the first Readers
\* step the variables hold their Init sentinels and the reader invariants
\* are stated over post-Readers states only. The readers re-evaluate on
\* every QueueArrive too, exactly as the real gate re-reads the snapshot
\* when a message lands during the dwell.
Readers ==
    /\ phase # "decided"
    /\ askAutoApprovalApproved' = RealApproval(askType, askTimeApproves, freshApproves, queued /\ RealClaimGate(askType, askTimeApproves))
    /\ queueClaimAllowed' = RealClaimGate(askType, askTimeApproves)
    /\ UNCHANGED <<askType, queued, askTimeApproves, freshApproves, phase, decidedBy>>

Next ==
    QueueArrive \/ PolicyApprove \/ UserClick \/ QueueResolve \/ Readers

Spec == Init /\ [][Next]_vars

\* #1574: a queued message never approves a command ask the policy did not approve.
NoQueueApprovalWithoutPolicy ==
    (phase = "decided" /\ decidedBy = "queue") => (askType # "command" \/ askTimeApproves)

\* The consume-site re-check must re-approve under fresh state before the consume.
NoQueueApprovalWithoutFreshPolicy ==
    (phase = "decided" /\ decidedBy = "queue" /\ askType = "command") => freshApproves

\* The real readers agree with the gate model: a command ask is claimable
\* only when the ask-time policy approves, a claimed command ask defers
\* ("ask") to the fresh re-check instead of approving sight unseen, and an
\* unclaimed command the fresh policy denies reads "deny".
ReadersAgreeWithGate ==
    \* Vacuous until the first Readers step assigns the variables.
    /\ (askAutoApprovalApproved = "ask" /\ queueClaimAllowed = FALSE)
       \/ (askType = "command" /\ queueClaimAllowed => askTimeApproves)
    /\ (askAutoApprovalApproved = "ask" /\ queueClaimAllowed = FALSE)
       \/ (askType = "command" /\ queued /\ queueClaimAllowed => askAutoApprovalApproved = "ask")
    /\ (askAutoApprovalApproved = "ask" /\ queueClaimAllowed = FALSE)
       \/ (askType = "command" /\ ~queued /\ ~freshApproves => askAutoApprovalApproved = "deny")

\* Corollary over the resolution event (cr-dry-run round): a command ask the
\* queue resolved stands only when both policy oracles approve it. The
\* BadReaders sabotage cfg falsifies the reader definitions directly.
NoReaderApprovalWithoutBothApproves ==
    (phase = "decided" /\ decidedBy = "queue" /\ askType = "command") =>
        (askTimeApproves /\ freshApproves)

====
