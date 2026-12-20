---- MODULE EvalComparisonInputs ----
\* Source: codingRepetitionPlan, CLI minutes, and side-results.json.
\* Sink: timers, paired report values, and candidate summary outcomes.
\* Failures: timer overflow, incomplete keys, invalid metric values, or inconsistent outcomes.
\* Invariants: TimerSafe, KeysComplete, ValuesSafe, and OutcomesAgree.
\* Scope: parsing and metric content are oracles. Integer keys stand for fixture/repetition pairs.
\* Expect: shared validation holds; removing each check violates its invariant.
\* Stance: review findings preceded their invariants. Outcome agreement follows the simplification request.
\* Review total: 0 covered, 3 added, 1 gap.
\* PR 2154: discussion_r4624089802, discussion_r4624089824, and discussion_r4719753641 added checks.
\* PR 2154: discussion_r4725130159 is a gap; this model cannot check test fixture construction.
\* Replay: incomplete keys, 35792 minutes, and null duration fail with the fixed validator.
\* Replay: the corrected JSON fixture helper preserves absent duration; the old helper fails its assertion.
\* Property: coding-report.test.ts checks input kinds, key sets, and baseline/candidate outcome agreement.
\* Property: coding-compare-script.test.ts checks CLI timer bounds.
\* Property: coding-fixtures.test.ts checks literal plan entries independently of the builder.
\* Refactor: move outcome agreement from coding-summary.mts to validateSideResultFile.
\* Summary behavior stays the same. Comparison now rejects inconsistent record and metric outcomes.
\* Expect: NoCheckOutcomes fails; valid outcomes remain accepted for both side labels.
\* Prior result: base passed in 696 states. All three original controls failed their invariants.
\* Prior findings: no additional code bug or false alarm was found by TLC.
\* Prior gate: 410 evaluation tests, both type checks, and applicable lint passed.
\* Prior cost: about 35 agent minutes, including shared review work.
\* Run: TLA_JAR=<jar> docs/architecture/tla/check.sh EvalComparisonInputs.
\* This model does not prove the implementation correct.
\* Result: base passes in 708 states. All four negative controls fail their invariants.
\* Replay: both side-label tests fail on the old validator and pass with shared outcome validation.
\* Findings: the old comparison accepted inconsistent outcomes. No additional model defect was found.
\* Gate: 426 evaluation tests, 33 workflow tests, both type checks, and applicable lint pass.
\* Cost: about 9 additional agent minutes shared across this simplification.
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS Inputs, Minutes, ExpectedKeys, CheckKeys, CheckTimer, CheckValues, CheckOutcomes
VARIABLES keys, agrees, minutes, metric, result
vars == <<keys, agrees, minutes, metric, result>>
\* A metric is one field that the report reads, and the kind of its JSON value.
Metrics == {"duration", "usd", "outcome"} \X {"valid", "absent", "null", "wrongType", "outOfRange", "mismatched"}
ValueOk == metric[2] = "valid" \/ metric = <<"duration", "absent">>
KeySet == {keys[i] : i \in DOMAIN keys}
Complete == KeySet = ExpectedKeys /\ Len(keys) = Cardinality(ExpectedKeys) /\ agrees
\* Values vary only with good keys and timer, because the checks are independent.
Init == /\ keys \in Inputs /\ agrees \in BOOLEAN /\ minutes \in Minutes
        /\ metric \in Metrics
        /\ metric # <<"duration", "valid">> => (Complete /\ minutes = 1)
        /\ result = "pending"
Validate == /\ result = "pending"
            /\ result' = IF (~CheckKeys \/ Complete) /\ (~CheckTimer \/ minutes <= 35791)
                           /\ (~CheckValues \/ ValueOk \/ metric = <<"outcome", "mismatched">>)
                           /\ (~CheckOutcomes \/ metric # <<"outcome", "mismatched">>)
                          THEN "accepted" ELSE "rejected"
            /\ UNCHANGED <<keys, agrees, minutes, metric>>
Next == Validate
Spec == Init /\ [][Next]_vars
KeysComplete == result = "accepted" => Complete
ValuesSafe == result = "accepted" => ValueOk
TimerSafe == result = "accepted" => minutes <= 2147483647 \div 60000
OutcomesAgree == result = "accepted" => metric # <<"outcome", "mismatched">>
====
