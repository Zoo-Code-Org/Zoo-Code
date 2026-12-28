---- MODULE TaskRequestOverlap ----
\* Source: the first read of a request stream in Task.attemptApiRequest.
\* Sink: Task.ask receives api_req_failed before the attempt can retry.
\* Failure: a synthetic first-chunk 429 ends the attempt without the manual retry prompt.
\* Invariant: a first-chunk rejection enters the prompt before another attempt.
\* Expectation: TLC rejects a direct transition from rejection to failure.
\* Result: TLC passed 6 states and rejected SkipPrompt after 4 states.
\* Replay: focused tests reach the ask and resume after a Retry response. No new failure.
\* PR #3212 finding 2: the ask is a wait for input.
\* Invariant was written after receipt of the review and before the test change.
\* Review ratchet: 0 covered, 1 added, 10 gaps (3, 4, 10 through 17).
\* Handler and listener wiring, fixture quality, and PR scope and text need review.
\* Gateway and title scheduling are inputs. The model stops at the request attempt.

CONSTANT SkipPrompt
VARIABLES titleHoldsSlot, attempt

Init ==
    /\ titleHoldsSlot = FALSE
    /\ attempt = "ready"

TitleSlot ==
    /\ titleHoldsSlot' = ~titleHoldsSlot
    /\ UNCHANGED attempt

FirstRead ==
    /\ attempt = "ready"
    /\ attempt' = IF ~titleHoldsSlot THEN "stream"
                  ELSE IF SkipPrompt THEN "failed" ELSE "prompt"
    /\ UNCHANGED titleHoldsSlot

Retry ==
    /\ attempt = "prompt"
    /\ attempt' = "ready"
    /\ UNCHANGED titleHoldsSlot

Next == TitleSlot \/ FirstRead \/ Retry

WaitForRetry == attempt \in {"ready", "prompt", "stream"}
====
