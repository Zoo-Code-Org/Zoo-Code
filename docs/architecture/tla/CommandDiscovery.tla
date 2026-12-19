---- MODULE CommandDiscovery ----
(* PR #3040. Source: directory iterator in collectCommandFiles.
   Sinks: another directory open and ordered entries sent for processing.
   Expect no directory opens after exhaustion and stable order within
   the accepted entries. Iterator order is an oracle. Membership after
   truncation is not modeled as independent of filesystem order.
   Review ratchet: 2 added. Budget and ordering fault checks must fail.
   Observed: six states pass, and both fault checks fail.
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
