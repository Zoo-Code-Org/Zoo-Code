---- MODULE EvalBaselineReport ----
\* Source: baseline records and candidate pins. Sink: renderReleaseComparison.
\* Failures: corrupt reports, normal comparisons of incompatible pins, or rejection of valid historical records.
\* Invariants: ReportsVerified, ComparisonsCompatible, and GoodRecordsReadable.
\* Expect: separating reporting removes irrelevant promotion inputs without changing accepted reports.
\* Scope: JSON validation and pin comparison remain input oracles.
\* This extracts the reporting guarantees from EvalBaselines. No runtime report policy changes.
\* Preserve positive and negative cases. Every removed guard must still fail its invariant.
\* Sources: GitHub artifact validation; Lamport, A Science of Concurrent Programs, sections 1.6 and 5.1.3.
\* Result: base passes in 20 states. All three removed-guard configurations fail.
\* No unexpected defect was found. Runtime report validation and its positive-path tests are unchanged.
\* Cost: one extracted model, four configurations, and one shared predicate. Time was not measured.
\* The extracted invariants preceded the runtime simplification.
\* Review ratchet, PR 2809 CodeRabbit Regression Evidence: covered. The compatible oracle includes repetitions.
\* A repetition-count test now exercises that input.
\* Review ratchet, PR 2809 second round: added pricesMatch. The compatible oracle hid the price tables.
\* Expect: NoPrices violates ComparisonsCompatible. Result: it does. Base passes in 40 states.
\* Gap: tool totals from partial runs. Report arithmetic is outside the model. A unit test covers it.
\* Review ratchet: 1 covered, 1 added, 1 gap.
EXTENDS Naturals, EvalBaselineRecord
CONSTANTS Inputs, CheckIntegrity, CheckCompatibility, CheckHistory, CheckPrices
VARIABLES input, stage
vars == <<input, stage>>
Init == /\ input \in Inputs
        /\ stage = "read"
Verify == /\ stage = "read"
          /\ stage' = IF AcceptRecord(input.integrity, CheckIntegrity) /\ (CheckHistory \/ ~input.rendererChanged)
                       THEN "verified" ELSE "rejected"
          /\ UNCHANGED input
\* pricesMatch: the price-table identities agree, or one side has no priced runs.
Report == /\ stage = "verified"
          /\ stage' = IF ~CheckCompatibility \/ (input.compatible /\ (~CheckPrices \/ input.pricesMatch))
                       THEN "comparison" ELSE "incompatible"
          /\ UNCHANGED input
Next == Verify \/ Report
Spec == Init /\ [][Next]_vars
ReportsVerified == stage \in {"verified", "comparison", "incompatible"} => input.integrity
ComparisonsCompatible == stage = "comparison" => (input.compatible /\ input.pricesMatch)
GoodRecordsReadable == (input.integrity /\ stage # "read") => stage # "rejected"
====
