---- MODULE EvalPerformanceCollection ----
\* Source: task events and host samples. Sink: terminal measurement in runAgentFixture and createHostSampler.
\* Failure: drain, repeated terminals, or foreign events replace a completed measurement.
\* Invariant: FrozenTerminal. Expect: a removed freeze guard permits a late sample to replace the terminal.
\* CPU collection and clocks are oracles. Base passes in 8 states. NoFreeze fails. No unexpected defect was found.
\* Local review: Stop means an actual run terminal. A model message without a stop remains a running observation.
\* A timeout replay failed before the timing fix and passes after it. The Stop abstraction already covers the rule.
\* Cost: one model and two configs. Time was not measured. Review ratchet: 0 covered, 1 added, 0 gap.
\* PR #3066 discussion_r4956765534: added captured equality; the original range invariant missed an in-range mutation.
EXTENDS Naturals
CONSTANT Freeze
VARIABLES phase, terminal, observation, captured
vars == <<phase, terminal, observation, captured>>
Init == /\ phase = "running" /\ terminal = 0 /\ observation = 0 /\ captured = 0
Observe == /\ phase = "running" /\ observation < 2
           /\ observation' = observation + 1
           /\ UNCHANGED <<phase, terminal, captured>>
Stop == /\ phase = "running" /\ observation > 0
        /\ phase' = "draining" /\ terminal' = observation /\ captured' = observation /\ UNCHANGED observation
Late == /\ phase = "draining" /\ observation < 3
        /\ observation' = observation + 1
        /\ terminal' = IF Freeze THEN terminal ELSE observation + 1
        /\ UNCHANGED <<phase, captured>>
Next == Observe \/ Stop \/ Late
Spec == Init /\ [][Next]_vars
FrozenTerminal == phase = "draining" => terminal = captured
====
