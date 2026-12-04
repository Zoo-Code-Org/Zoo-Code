---- MODULE GeminiStreamEnd ----
\* Source: the SDK stream iterator that GeminiHandler.createMessage consumes
\* (models.generateContentStream). Sink: the createMessage completion decision
\* after the consumption loop.
\* Failure: a stream that ends while its final event is still unframed raised
\* a hard provider error, so delivered events were lost behind 'Incomplete
\* JSON segment at the end' (issue 2682), and a first-attempt end with no
\* delivered event failed instead of retrying the clean request.
\* Invariants: UnframedEndCompletes, AbortSurfaces, OtherErrorsSurface,
\* ZeroDeliveryRetried.
\* Expect Raw to fail UnframedEndCompletes, RetryOff to fail ZeroDeliveryRetried,
\* AbortMasked to fail AbortSurfaces and SwallowAll to fail OtherErrorsSurface.
\* Result: fixed passes in 35 states; Raw (23), RetryOff (12), AbortMasked (16)
\* and SwallowAll (18) each fail exactly the invariant named above. Each
\* sabotage run takes less than 1 second; the whole gate runs in seconds.
\* Findings: no model failure beyond the pinned defects. A RetryOff run first
\* passed vacuously because the invariant read the RetryZero constant; the
\* invariant is now an unconditional unreachability claim.
\* False alarms: none. The retry restarts the settlement, so a second unframed
\* end still surfaces; OtherErrorsSurface stays unconditional on purpose.
\* The provider test replays every invariant sentence on the real handler.
\* Review: 0 covered, 0 added, 0 gap (first round).
\* Cost: about 15 minutes of agent work; each TLC run takes less than 1 second.
\* The SDK settlement names are oracles; the delivered event values are
\* outside this model (Task consumes them).
EXTENDS Naturals

CONSTANTS TolerateUnframed, AbortFirst, TolerateAnyError, RetryZero

VARIABLES settlement, aborted, delivered, attempts, outcome
vars == <<settlement, aborted, delivered, attempts, outcome>>

Settlements == {"clean", "unframed", "otherError"}
Outcomes == {"completed", "providerError", "abortError", "none"}

\* The sink decision is a pure policy over how the iterator settled, whether
\* the request was aborted, whether an event was delivered, and the attempt.
Surface(settle, ab, del, att) ==
    \* An abort check that runs first never lets tolerance mask the abort.
    IF AbortFirst /\ ab THEN "abortError"
    \* A tolerance broad enough to cover every error is the SwallowAll defect.
    ELSE IF TolerateAnyError /\ settle # "clean" THEN "completed"
    \* A tolerance applied before the abort check masks it (AbortMasked defect).
    ELSE IF ~AbortFirst /\ TolerateUnframed /\ settle = "unframed" THEN "completed"
    ELSE IF ab THEN "abortError"
    ELSE IF settle = "clean" THEN "completed"
    \* The fix: an unframed end still delivered every complete event.
    ELSE IF settle = "unframed" /\ TolerateUnframed /\ del THEN "completed"
    ELSE "providerError"

\* A zero-delivery unframed end on the first attempt retries the request:
\* nothing was yielded, so a redo is clean.
CanRetry == RetryZero /\ settlement = "unframed" /\ ~aborted /\ ~delivered /\ attempts = 0

Init == /\ settlement \in Settlements
        /\ aborted \in BOOLEAN
        /\ delivered = FALSE
        /\ attempts = 0
        /\ outcome = "none"

Deliver == /\ outcome = "none" /\ ~delivered
           /\ delivered' = TRUE
           /\ UNCHANGED <<settlement, aborted, attempts, outcome>>

Settle == /\ outcome = "none" /\ ~CanRetry
          /\ outcome' = Surface(settlement, aborted, delivered, attempts)
          /\ UNCHANGED <<settlement, aborted, delivered, attempts>>

Retry == /\ CanRetry /\ outcome = "none"
         /\ attempts' = 1
         /\ settlement' \in Settlements
         /\ delivered' = FALSE
         /\ UNCHANGED <<aborted, outcome>>

\* A settled outcome is terminal; the stuttering step keeps TLC's deadlock
\* check meaningful for states that are stuck before settling.
Termination == outcome # "none" /\ UNCHANGED vars

Next == Deliver \/ Settle \/ Retry \/ Termination

Spec == Init /\ [][Next]_vars

UnframedEndCompletes ==
    (outcome # "none" /\ settlement = "unframed" /\ ~aborted /\ delivered) =>
        outcome = "completed"

AbortSurfaces == (outcome # "none" /\ aborted) => outcome = "abortError"

OtherErrorsSurface ==
    (outcome # "none" /\ settlement = "otherError" /\ ~aborted) =>
        outcome = "providerError"

\* A settled zero-delivery unframed end on the first attempt must be
\* unreachable: the policy retries it instead of failing it. The claim is
\* unconditional, so switching RetryZero off in a sabotage run violates it.
ZeroDeliveryRetried ==
    ~(outcome # "none" /\ settlement = "unframed" /\ ~aborted /\
        ~delivered /\ attempts = 0)

====
