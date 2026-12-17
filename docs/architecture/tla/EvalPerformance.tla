---- MODULE EvalPerformance ----
\* Source: performance observations. Sink: comparePerformance in performance.ts.
\* Failures: missing data becomes zero, failed work disappears, or incompatible runs compare normally.
\* Invariants: AvailableMeansMeasured, FailedWorkIncluded, and ComparableMeansCompatible.
\* Expect: sabotage checks expose each missing guard. No new product defect is expected.
\* Scope: instrumentation and provider semantics are input oracles. This model does not prove their implementation.
\* Local review: a nonnegative count helper rejected negative percentage deltas. Add ValidMeasurementsAvailable.
\* Expect: RejectNegative fails for a measured improvement. Result: it fails. The real-code replay failed before the fix.
\* Base passes in 96 states. Four sabotage variants fail. The signed-delta property test passes after the fix.
\* Cost: one model and five configs. Time was not measured. Review ratchet: 0 covered, 0 added, 0 gap.
EXTENDS Integers
CONSTANTS CheckMeasured, CheckFailures, CheckCompatible, RejectNegative
VARIABLES delta, measured, successes, compatible, failedWork, stage, available, numerator, compared
vars == <<delta, measured, successes, compatible, failedWork, stage, available, numerator, compared>>
Init == /\ delta \in (-1)..1
        /\ measured \in BOOLEAN
        /\ successes \in 0..1
        /\ compatible \in BOOLEAN
        /\ failedWork \in 0..1
        /\ stage = "observe"
        /\ available = FALSE
        /\ numerator = 0
        /\ compared = FALSE
Report == /\ stage = "observe"
          /\ stage' = "report"
          /\ available' = ((successes > 0) /\ (~CheckMeasured \/ measured) /\ (~RejectNegative \/ delta >= 0))
          /\ numerator' = 1 + (IF CheckFailures THEN failedWork ELSE 0)
          /\ compared' = (~CheckCompatible \/ compatible)
          /\ UNCHANGED <<delta, measured, successes, compatible, failedWork>>
Next == Report
Spec == Init /\ [][Next]_vars
AvailableMeansMeasured == available => (measured /\ successes > 0)
FailedWorkIncluded == stage = "report" => numerator = 1 + failedWork
ComparableMeansCompatible == compared => compatible
ValidMeasurementsAvailable == (stage = "report" /\ measured /\ successes > 0) => available
====
