---- MODULE EvalPerformanceDriver ----
\* Sources: approved refs, collector readiness, observer outcome, owned output, and terminal events.
\* Sinks: preparation, task dispatch, telemetry read, manifest cleanup, and lock release.
\* Expect: removed guards expose each named failure. I/O and subscriber outcomes are independent oracles.
\* PR #3066 reviews 6384520918, 6384989050, and 6385318575: 1 covered, 9 added, 0 gap.
\* Review 6385715100: add an independent observer oracle, preparation ordering, and timeout shutdown ordering.
\* The preparation-hook finding appears twice in that review. It counts once: 1 covered, 12 added, 0 gap total.
\* Sources in code: withWorkspaceCapture, runAgentFixture, and API.emitCondensationStarted.
\* Complete means a controller-accepted terminal; an ignored model message does not complete the task.
\* Simplify: phase distinguishes closed from escaped. There is no separate cleanup or preparation boolean.
\* Group immutable inputs and share Move. Keep signals between work and close; do not fuse those boundaries.
\* Keep observerSucceeded independent of collector. The observer sabotage holds the collector ready.
\* Guidance: https://learntla.com/topics/optimization.html and https://learntla.com/topics/tips.html
\* Result: base passes in 480 states. All eight sabotage configs fail. No new defect was found beyond review.
\* Signal and close projections match the prior model with both guard settings. New preparation states add coverage.
\* Cost: one model and nine configs. Time was not measured. This model checks safety, not eventual shutdown.
EXTENDS Naturals
CONSTANT Guard
VARIABLES phase, approved, owns, persisted, collector, observerSucceeded, signals
inputs == <<approved, owns, persisted, collector, observerSucceeded>>
vars == <<phase, inputs, signals>>
Active == {"ready", "prepared", "started", "completed", "timed-out", "executed", "read", "removed", "observed", "interrupt", "unprepared-start", "delayed-shutdown"}
Init == /\ phase = "ready" /\ signals = 0
        /\ approved \in BOOLEAN /\ owns \in BOOLEAN /\ persisted \in BOOLEAN
        /\ collector \in BOOLEAN /\ observerSucceeded \in BOOLEAN
Move(from, to) == /\ phase \in from /\ phase' = to /\ UNCHANGED <<inputs, signals>>
Execute == (~Guard \/ approved) /\ Move({"ready"}, "executed")
Remove == (~Guard \/ owns) /\ Move({"ready"}, "removed")
Prepare == Move({"ready"}, "prepared")
Start == /\ (phase = "prepared" \/ (~Guard /\ phase = "ready")) /\ (Guard \/ collector)
         /\ Move({"ready", "prepared"}, IF phase = "prepared" THEN "started" ELSE "unprepared-start")
Complete == Move({"started"}, "completed")
Timeout == Move({"started"}, "timed-out")
Read == /\ (~Guard \/ persisted) /\ (~Guard \/ phase # "timed-out")
        /\ Move({"ready", "completed", "timed-out"}, IF phase = "timed-out" THEN "delayed-shutdown" ELSE "read")
ObservationDispatch == approved /\ (Guard \/ observerSucceeded) /\ Move({"ready"}, "observed")
AfterSignal(p, n) == IF ~Guard /\ n = 1 THEN "escaped" ELSE IF p = "closing" THEN "closing" ELSE "interrupt"
Signal == /\ phase \in Active \cup {"closing"} /\ signals < 2
          /\ phase' = AfterSignal(phase, signals) /\ signals' = signals + 1 /\ UNCHANGED inputs
BeginClose == Move(Active, "closing")
Close == Move({"closing"}, "closed")
Next == Execute \/ Remove \/ Prepare \/ Start \/ Complete \/ Timeout \/ Read \/ ObservationDispatch \/ Signal \/ BeginClose \/ Close
Spec == Init /\ [][Next]_vars
ExecutionApproved == phase \in {"executed", "observed"} => approved
ReadAfterPersistence == phase = "read" => persisted
CleanupOwned == phase = "removed" => owns
CorrectnessIndependent == phase = "prepared" => ENABLED Start
InterruptedCleanup == phase # "escaped"
ObservationIndependent == (phase = "ready" /\ approved) => ENABLED ObservationDispatch
PreparationBeforeDispatch == phase # "unprepared-start"
TimeoutDoesNotWait == phase # "delayed-shutdown"
====
