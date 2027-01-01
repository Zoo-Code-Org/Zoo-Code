---- MODULE ProjectRuleRetry ----
EXTENDS Naturals
\* Source: readProjectRuleFileOnce reports a changed identity or outside path.
\* Sink: rule bytes returned to the prompt collector.
\* Failure: one transient change drops a local rule or an outside path is read.
\* Expectation before fix: a transient change is rejected without retry.
\* Review ratchet: #3005 Claude review, 0 covered, 1 added, 0 gaps.
\* Cost: one bounded retry model. Result: 11 base states pass; no-retry
\* fault fails at 6 states. Real-code transient and persistent tests pass.
\* Limit: each attempt outcome is an oracle; no timing rate is modeled.
CONSTANT RetryAllowed
VARIABLES scenario, attempt, result
vars == <<scenario, attempt, result>>

Init ==
    /\ scenario \in {"stable", "transient", "persistent", "outside"}
    /\ attempt = 0
    /\ result = "pending"

Check ==
    /\ result = "pending"
    /\ IF scenario = "outside" THEN
          /\ result' = "reject"
          /\ UNCHANGED attempt
       ELSE IF scenario = "persistent" \/ (scenario = "transient" /\ attempt = 0) THEN
          IF RetryAllowed /\ attempt < 2 THEN
              /\ attempt' = attempt + 1
              /\ UNCHANGED result
          ELSE
              /\ result' = "reject"
              /\ UNCHANGED attempt
       ELSE
          /\ result' = "read"
          /\ UNCHANGED attempt
    /\ UNCHANGED scenario

Spec == Init /\ [][Check]_vars
TypeOK == scenario \in {"stable", "transient", "persistent", "outside"} /\ attempt \in 0..2 /\ result \in {"pending", "read", "reject"}
TransientRead == (scenario = "transient" /\ result # "pending") => result = "read"
OutsideRejected == (scenario = "outside" /\ result # "pending") => result = "reject"
PersistentRejected == (scenario = "persistent" /\ result # "pending") => result = "reject"
====
