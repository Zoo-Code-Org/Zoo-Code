---- MODULE EvalPerformancePlan ----
\* Source: performance-run environment. Sink: replay variant order and sampling mode.
\* Expect: each removed guard exposes an invalid repetition count, order, or sampler selection.
\* Parser validity is an oracle. The domain represents counts below, inside, and above the accepted range.
\* Invariants: ValidRepeats, AlternatingOrder, and SamplingSelection.
\* PR #3066 review 6386088074 requests direct plan tests. This model does not check test assertion strength.
\* Result: base passes in 64 states. Three sabotage configs fail. Code properties pass. No new product defect was found.
\* Simplify: derive validation and environment outputs from immutable inputs. Store only the plan phase.
\* Cost: one model, four configs, and one code property suite. Time was not measured.
EXTENDS Integers
CONSTANT Guard
VARIABLES repeats, integer, overhead, index, stage
vars == <<repeats, integer, overhead, index, stage>>
Init == /\ repeats \in {1, 2, 100, 101} /\ integer \in BOOLEAN /\ overhead \in BOOLEAN /\ index \in 0..1
        /\ stage = "input"
Plan == /\ stage = "input" /\ stage' = "planned" /\ UNCHANGED <<repeats, integer, overhead, index>>
accepted == stage = "planned" /\ (~Guard \/ (integer /\ repeats >= 2 /\ repeats <= 100))
first == IF Guard /\ index = 1 THEN "candidate" ELSE "base"
baseSampling == IF Guard /\ overhead THEN "0" ELSE "1"
candidateSampling == "1"
Spec == Init /\ [][Plan]_vars
ValidRepeats == accepted => (integer /\ repeats >= 2 /\ repeats <= 100)
AlternatingOrder == stage = "planned" => first = (IF index = 0 THEN "base" ELSE "candidate")
SamplingSelection == stage = "planned" => (baseSampling = (IF overhead THEN "0" ELSE "1") /\ candidateSampling = "1")
====
