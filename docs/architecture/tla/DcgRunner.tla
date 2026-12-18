---- MODULE DcgRunner ----
\* Source: runner.ts runDcg builds the dcg test argv. Sink: the runner timer fails the evaluation.
\* Failure: with no explicit agent argument, machine-bound auto-detection can eat the whole
\* 3 s budget and the evaluation rejects as "DCG evaluation timed out".
\* Invariant: NoDetectionTimeout. No reachable evaluation ends in the timeout phase.
\* The explicit --agent zoo argument skips auto-detection, so the budget covers evaluation only.
\* Auto-detection cost is a free variable: the real cost is machine dependent (oracle).
\* Evaluation work and the budget are oracles. The model does not prove the JSON parse.
\* Constants: ExplicitAgent, DetectionTicks, EvalTicks, Budget. One tick step is one budget unit.
\* Result: base cfg holds (3 states). SlowAutoDetection cfg fails NoDetectionTimeout. This is
\* the issue reproduction: dcg v0.7.7 replay, checksum verified, gave 10-20 ms both ways on a
\* fast box and the reporter measured 3.2-5.5 s detection on a slow Windows box.
\* Control: no explicit agent with a 2-tick detection resolves inside the budget (manual run).
\* Cost: one agent, three model runs, under 5 minutes.
EXTENDS Naturals

VARIABLES budget, ticks, phase
vars == <<budget, ticks, phase>>

ExplicitAgent == TRUE
DetectionTicks == 2
EvalTicks == 2
Budget == 4

Phase == {"detecting", "evaluating", "resolved", "timeout"}

Init == /\ budget = Budget
        /\ ticks = 0
        /\ phase = IF ExplicitAgent THEN "evaluating" ELSE "detecting"

Detect == /\ phase = "detecting"
          /\ budget > 0
          /\ budget' = budget - 1
          /\ IF ticks + 1 >= DetectionTicks
             THEN /\ phase' = "evaluating"
                  /\ ticks' = 0
             ELSE /\ phase' = "detecting"
                  /\ ticks' = ticks + 1

Evaluate == /\ phase = "evaluating"
            /\ budget > 0
            /\ budget' = budget - 1
            /\ IF ticks + 1 >= EvalTicks
               THEN /\ phase' = "resolved"
                    /\ ticks' = 0
               ELSE /\ phase' = "evaluating"
                    /\ ticks' = ticks + 1

Timeout == /\ phase \in {"detecting", "evaluating"}
           /\ budget = 0
           /\ phase' = "timeout"
           /\ UNCHANGED <<budget, ticks>>

Next == Detect \/ Evaluate \/ Timeout

Spec == Init /\ [][Next]_vars

TypeOK == /\ budget \in 0..Budget
          /\ ticks \in 0..(DetectionTicks + EvalTicks)
          /\ phase \in Phase

NoDetectionTimeout == phase # "timeout"

====
