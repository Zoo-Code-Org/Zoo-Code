---- MODULE EvalPerformanceDriver ----
\* Sources: dispatch refs, collector readiness, output ownership, and signal deliveries.
\* Sinks: approved preparation, correctness start, host read, manifest cleanup, and lock release.
\* PR #3066 review 6384520918: added guards for security, collector handoff, startup, and repeated signals.
\* Thread discussion_r4956765540: added manifest ownership. Renderer acknowledgement is also a read handoff.
\* Expect: each removed guard violates its source-to-sink rule. The inputs and writes are oracles.
\* The model does not inspect workflow expression syntax or prove the actual renderer marker.
\* Result: base passes in 360 states. All five removed-guard configs fail their matching invariant.
\* Cost: one model and six configs. Time was not measured. Review ratchet: 1 covered, 7 added, 0 gap.
\* PR #3066 discussion_r4957148671: added active work and cleanup signal orders.
\* Review 6384989050 collector-build failure is covered by CorrectnessIndependent.
\* Code: buildPerformanceCollector and collectorReadiness keep absent instrumentation advisory.
EXTENDS Naturals
CONSTANT Guard
VARIABLES phase, approved, owns, persisted, collector, grace, signals, cleanup
vars == <<phase, approved, owns, persisted, collector, grace, signals, cleanup>>
Init == /\ phase = "ready"
        /\ approved \in BOOLEAN /\ owns \in BOOLEAN /\ persisted \in BOOLEAN
        /\ collector \in BOOLEAN /\ grace \in BOOLEAN /\ signals = 0 /\ cleanup = FALSE
Execute == /\ phase = "ready" /\ (~Guard \/ approved)
           /\ phase' = "executed" /\ UNCHANGED <<approved, owns, persisted, collector, grace, signals, cleanup>>
Start == /\ phase = "ready" /\ (collector \/ (Guard /\ grace))
         /\ phase' = "started" /\ UNCHANGED <<approved, owns, persisted, collector, grace, signals, cleanup>>
Read == /\ phase = "ready" /\ (~Guard \/ persisted)
        /\ phase' = "read" /\ UNCHANGED <<approved, owns, persisted, collector, grace, signals, cleanup>>
Remove == /\ phase = "ready" /\ (~Guard \/ owns)
          /\ phase' = "removed" /\ UNCHANGED <<approved, owns, persisted, collector, grace, signals, cleanup>>
Signal == /\ phase \in {"ready", "started", "executed", "read", "removed", "interrupt", "closing"} /\ signals < 2
          /\ phase' = IF ~Guard /\ signals = 1 THEN "exited" ELSE IF phase = "closing" THEN "closing" ELSE "interrupt"
          /\ signals' = signals + 1
          /\ UNCHANGED <<approved, owns, persisted, collector, grace, cleanup>>
BeginClose == /\ phase \in {"ready", "started", "executed", "read", "removed", "interrupt"}
              /\ phase' = "closing" /\ UNCHANGED <<approved, owns, persisted, collector, grace, signals, cleanup>>
Close == /\ phase = "closing" /\ phase' = "exited" /\ cleanup' = TRUE
         /\ UNCHANGED <<approved, owns, persisted, collector, grace, signals>>
Next == Execute \/ Start \/ Read \/ Remove \/ Signal \/ BeginClose \/ Close
Spec == Init /\ [][Next]_vars
ExecutionApproved == phase = "executed" => approved
ReadAfterPersistence == phase = "read" => persisted
CleanupOwned == phase = "removed" => owns
CorrectnessIndependent == (phase = "ready" /\ grace) => ENABLED Start
InterruptedCleanup == (phase = "exited" /\ signals > 0) => cleanup
====
