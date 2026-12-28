---- MODULE CommandDiscovery ----
(* PR #3040. Source: directory iterator in collectCommandFiles.
   Sinks: another directory open and ordered entries sent for processing.
   Expect no directory opens after exhaustion and stable order within
   the accepted entries. Iterator order is an oracle. Membership after
   truncation is not modeled as independent of filesystem order.
   Review ratchet: 2 added. Budget and ordering fault checks must fail.
   Observed: six states pass, and both fault checks fail.
   Final review at 64cb9e8a: 0 covered, 0 added, 3 gaps.
   Depth, shortest alias, and broken-link continuation need path and error
   state. This iterator-only model cannot express them. Focused tests use
   collectCommandFiles through getCommands and check all three outcomes.
   Expect this model to find no new fault in this test-only change.
   Review at 3d9d3ba: 0 covered, 0 added, 1 gap. Windows path
   normalization is a test-fixture boundary outside this model.
   Review of #3042: 0 covered, 0 added, 1 gap. Independent source
   budgets require two scans; this one-scan model cannot express them.
   A getCommands test checks that project work follows a full global scan.
   Cost: about five minutes for the model and checks.
   Real tests check iterator closure, budget, and ordering.
*)
EXTENDS Integers, Sequences
CONSTANTS Guard, Sort
VARIABLE input
Inputs == [budget : 0..2, entries : {<<1,2>>, <<2,1>>}]
Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input
Opens == ~Guard \/ input.budget > 0
Accepted == SubSeq(input.entries, 1, input.budget)
Output == IF Sort /\ Len(Accepted) = 2 THEN <<1,2>> ELSE Accepted
StopsAtBudget == input.budget = 0 => ~Opens
Ordered == Len(Output) = 2 => Output[1] <= Output[2]
====
