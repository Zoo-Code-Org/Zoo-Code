---- MODULE EvalPerformanceDriverMC ----
EXTENDS EvalPerformanceDriver
\* Failure isolation must work when the collector is ready and the observer fails.
ObserverFailureSpec == (Init /\ collector = TRUE /\ observerSucceeded = FALSE) /\ [][Next]_vars
====
