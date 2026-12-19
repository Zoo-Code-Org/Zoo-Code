---- MODULE EvalPerformance ----
\* Source: performance observations. Sink: comparePerformance in performance.ts.
\* Failures: missing data becomes zero, failed work disappears, or incompatible runs compare normally.
\* Invariants: AvailableMeansMeasured, FailedWorkIncluded, and ComparableMeansCompatible.
\* Expect: sabotage checks expose each missing guard. No new product defect is expected.
\* Scope: instrumentation and provider semantics are input oracles. This model does not prove their implementation.
\* Local review: a nonnegative count helper rejected negative percentage deltas. Add ValidMeasurementsAvailable.
\* Expect: RejectNegative fails for a measured improvement. Result: it fails. The real-code replay failed before the fix.
\* Base passes in 96 states. Four sabotage variants fail. The signed-delta property test passes after the fix.
\* Cost: one model and five configs. Time was not measured. Review ratchet: 5 covered, 0 added, 17 gap.
\* PR #3066 review 6384520918: covered missing subset data, provider semantics, runtime identity, and zero accounting.
\* Threads: discussion_r4956765562 and discussion_r4956765571. The measured and compatible oracles cover these rules.
\* Gaps: workflow expression contexts, regression-evidence coverage, and three test-assertion findings.
\* Threads: discussion_r4956765514, discussion_r4956765552, discussion_r4956765557, discussion_r4956765581.
\* A runtime value model cannot inspect workflow syntax or test assertion strength; focused code tests cover these gaps.
\* Driver and event-sequence findings are counted in EvalPerformanceDriver and EvalPerformanceAttempts.
\* Round one: 4 covered, 8 added, 5 gaps. Round two adds 1 covered, 2 added, and 5 gaps.
\* Round two gaps are test strength: schemas, attribution, test-worker cleanup, handoff waiting, and trigger/sampler coverage.
\* PR #3066 threads: discussion_r4957148677, discussion_r4957148681, discussion_r4957148691, discussion_r4957148701.
\* Review 6384989050 also requires trigger and sampler code tests; model input oracles cannot inspect those test assertions.
\* Round three, PR #3066 review 6385318575: 1 covered runtime identity finding, 2 added isolation rules, 3 test-strength gaps.
\* Threads discussion_r4957421639 and discussion_r4957421649 plus the regression-evidence check require code tests.
\* ComparableMeansCompatible covers both seed and measurement runtime identities.
\* Simplification: derive three sink values instead of storing them. Their values change only with the report phase.
\* Retained-output equality is checked in a temporary reference model across all 16 guard combinations.
\* Guidance: https://learntla.com/topics/optimization.html and https://learntla.com/topics/tips.html
\* Round four, review 6385715100: three distinct findings add independent observer, preparation, and timeout rules in Driver.
\* Round five, review 6386088074: four test-strength gaps. Models cannot inspect pending-call assertions or code test coverage.
\* Thread discussion_r4958060827 covers await tests; the review also requests plan, launcher-read, and overlapping-tick tests.
\* The plan rules have a separate model. Removing await, ready, or pending guards makes the new code tests fail.
EXTENDS Integers
CONSTANTS CheckMeasured, CheckFailures, CheckCompatible, RejectNegative
VARIABLES delta, measured, successes, compatible, failedWork, stage
vars == <<delta, measured, successes, compatible, failedWork, stage>>
Init == /\ delta \in (-1)..1
        /\ measured \in BOOLEAN
        /\ successes \in 0..1
        /\ compatible \in BOOLEAN
        /\ failedWork \in 0..1
        /\ stage = "observe"
Report == /\ stage = "observe" /\ stage' = "report"
          /\ UNCHANGED <<delta, measured, successes, compatible, failedWork>>
available == stage = "report" /\ successes > 0 /\ (~CheckMeasured \/ measured) /\ (~RejectNegative \/ delta >= 0)
numerator == IF stage = "report" THEN 1 + (IF CheckFailures THEN failedWork ELSE 0) ELSE 0
compared == stage = "report" /\ (~CheckCompatible \/ compatible)
Next == Report
Spec == Init /\ [][Next]_vars
AvailableMeansMeasured == available => (measured /\ successes > 0)
FailedWorkIncluded == stage = "report" => numerator = 1 + failedWork
ComparableMeansCompatible == compared => compatible
ValidMeasurementsAvailable == (stage = "report" /\ measured /\ successes > 0) => available
====
