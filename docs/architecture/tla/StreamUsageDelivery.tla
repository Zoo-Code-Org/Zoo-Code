---- MODULE StreamUsageDelivery ----
EXTENDS Naturals
\* Models the order between three statements around one buffered stream read, in
\* src/api/providers/base-openai-compatible-provider.ts (and the same order the standard OpenAI
\* stream already uses in src/api/providers/openai.ts): reading the usage record off the chunk,
\* checking whether the caller has stopped, and handing the record to the caller ahead of the
\* verdict. One model because the rule is about order, not about a file: the two providers differ
\* only in what they do between the guard and the record.
\* Failure: the endpoint answers one read with both the text and the token counts. The caller
\* stops before that read is looked at. A guard that breaks before the usage is read discards
\* counts the endpoint already delivered, and the caller is left with its own abort error and no
\* cost for the tokens that were streamed.
\* Invariant: Safe - when the stream is over, the record is in the caller's hands.
\*
\* Expected before any run: with the record read ahead of the guard and handed over ahead of the
\* verdict, Safe holds even though the caller stopping right after the read is reachable; with the
\* record read behind the guard it must fail, and it must also fail when the abort verdict is
\* allowed to preempt a record that was already read.
\* Actual findings after the run: the plain config holds, 14 states generated and 10 distinct,
\*   depth 5. CaptureAfterGuard.cfg violates Safe after 10 generated and 9 distinct along
\*   CallerStops, LookAtChunk, Guard, Verdict: the caller stopped before anything looked at the
\*   read, the guard broke past it, and the record never left the chunk.
\*   VerdictPreemptsUsage.cfg violates Safe after 10 generated and 9 distinct along CallerStops,
\*   RecordAheadOfGuard, Guard, Verdict - the record was read, and the caller's own abort error
\*   was raised instead of handing it over.
\*   Two scratch probes kept outside the repo show the checks are not being satisfied by an empty
\*   set: the caller stopping right after the buffered read is reachable in the plain shape (2
\*   generated and 2 distinct along CallerStops), and a settled state where a stopped caller still
\*   received the record is reachable after 10 generated and 9 distinct along CallerStops,
\*   RecordAheadOfGuard, Guard, Verdict. Beyond TypeOK and Safe the plain run found nothing new:
\*   a null result, and a null result is data.
\* What the model does not carry: more than one chunk, the content and tool events the same read
\*   carries, and the malformed-chunk cases. The model has one buffered read because the finding is
\*   about the order of three statements around it; the yields that the guard suppresses, and the
\*   failure site a null chunk keeps at its choices reads, are pinned by rows in
\*   __tests__/base-openai-compatible-provider.spec.ts instead.
\* Checker status: TLA_JAR=<jar> ./check.sh StreamUsageDelivery, run from this folder through WSL
\*   bash, exits 0: ok StreamUsageDelivery.cfg (pass, 10 distinct states found), ok
\*   StreamUsageDelivery.CaptureAfterGuard.cfg (fail, 9), ok
\*   StreamUsageDelivery.VerdictPreemptsUsage.cfg (fail, 9). Each config matched its expectation, so
\*   no WRONG line was printed.
\* Toolchain: this Windows install has no java; the runs went through WSL bash against tla2tools.jar
\*   2.19 of 08 August 2024, sha256 936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88,
\*   kept outside the repo. Reproduce with TLA_JAR=<jar> ./check.sh StreamUsageDelivery in any shell
\*   that has a JVM. No CI step runs it yet.
\* Cost: 8 actions, 2 constants, 3 variables, 3 committed configs and 2 scratch probes; the whole
\*   state space is under 48 states, and each run finished in well under two seconds with java
\*   start-up most of that wall clock. Agent time, as a wall-clock estimate: about ten minutes -
\*   reading the guard block first, then the model, then the three configs. Two earlier candidates
\*   were rejected by TLC rather than by an invariant: an unparenthesized IF in Guard made TLC
\*   evaluate a conjunction against a string (exit 75), and the reviewed-order action left stopped
\*   unassigned (successor not completely specified). Both are recorded, not quietly fixed.
\* Review counts for this spec: 0 covered, 1 added, 0 gap. The added row is PR 1311 thread
\*   4789519785: this spec did not exist before the review, so nothing in it could have caught the
\*   finding. Stance caveat, stated plainly: the ratchet follows the review instead of preceding it,
\*   so it counts as added and not covered.
\* Replay on the code, measured rather than asserted: vitest 4.1.12 with
\*   --config vitest.api.config.ts on api/providers/__tests__/base-openai-compatible-provider.spec.ts
\*   collects 60 and fails 0 on the fixed code; with the record read back where the reviewed code
\*   read it, 60 collects and 1 fails - the new row that asks for the record after the stop. The
\*   fixed code against HEAD's spec file collects 58 and fails 0.
\*
\* Constants - every config assigns both, so no config can pass because one defaulted.
CONSTANT CapturesUsageBeforeGuard    \* TRUE: the usage record is read off the chunk ahead of the guard
CONSTANT DeliversUsageBeforeVerdict  \* TRUE: the record reaches the caller ahead of the abort verdict

VARIABLE usage  \* "buffered": the read returned it inside the chunk, "recorded": the provider holds it,
                \*   "delivered": the caller received it, "dropped": the verdict preempted it
VARIABLE stopped  \* TRUE once the caller has aborted
VARIABLE pc       \* "read": the read has returned, "check": the cancellation guard is next,
                  \*   "run": content and tool processing is next, "post": the loop is over and the
                  \*   verdict is next, "end": the stream is over

vars == <<usage, stopped, pc>>

TypeOK == /\ usage \in {"buffered", "recorded", "delivered", "dropped"}
        /\ stopped \in BOOLEAN
        /\ pc \in {"read", "check", "run", "post", "end"}

Init == usage = "buffered" /\ stopped = FALSE /\ pc = "read"

\* The caller's stop is the only concurrency here, and it can land at any point up to and
\* including the moment the read has returned but nothing has looked at it yet: that last one is
\* the interleaving the finding is about.
CallerStops == pc \in {"read", "check", "run"} /\ ~stopped /\ stopped' = TRUE
               /\ UNCHANGED <<usage, pc>>

\* The fixed order: the record comes off the chunk before the guard is evaluated.
RecordAheadOfGuard == CapturesUsageBeforeGuard /\ pc = "read" /\ usage = "buffered"
                      /\ usage' = "recorded" /\ pc' = "check"
                      /\ UNCHANGED stopped

\* The guard itself: it stops processing, so the rest of the iteration is skipped.
Guard == pc = "check" /\ pc' = (IF stopped THEN "post" ELSE "run") /\ UNCHANGED <<usage, stopped>>

\* The reviewed order: nothing looks at the record before the guard is evaluated.
LookAtChunk == ~CapturesUsageBeforeGuard /\ pc = "read" /\ pc' = "check"
             /\ UNCHANGED <<usage, stopped>>

RecordBehindGuard == ~CapturesUsageBeforeGuard /\ pc = "run" /\ pc' = "post"
                     /\ usage' = (IF usage = "buffered" THEN "recorded" ELSE usage)
                     /\ UNCHANGED stopped

\* With the record already read, processing simply runs to the end of the chunk.
ProcessOnly == CapturesUsageBeforeGuard /\ pc = "run" /\ pc' = "post" /\ UNCHANGED <<usage, stopped>>

\* The stream is over. The verdict and the record compete: the verdict is the caller's own abort
\* error, and a record that the endpoint already delivered must be handed over first.
Verdict == /\ pc = "post" /\ pc' = "end"
           /\ usage' = (IF usage = "buffered"
                        THEN "buffered"
                        ELSE IF DeliversUsageBeforeVerdict THEN "delivered"
                             ELSE IF stopped THEN "dropped" ELSE "delivered")
           /\ UNCHANGED stopped

Done == pc = "end" /\ UNCHANGED vars

Next == CallerStops \/ RecordAheadOfGuard \/ LookAtChunk \/ Guard \/ RecordBehindGuard \/ ProcessOnly
        \/ Verdict \/ Done

Spec == Init /\ [][Next]_vars

\* Once the stream is over, the caller holds the record the endpoint sent.
Safe == pc = "end" => usage = "delivered"

====
