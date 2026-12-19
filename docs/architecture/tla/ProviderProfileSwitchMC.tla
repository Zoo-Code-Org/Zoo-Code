---- MODULE ProviderProfileSwitchMC ----
(* Check independent safety projections without their Cartesian product.
   Source: ProviderProfileSwitch. Sink: its projection-local invariants.
   Expected: preserve each invariant and shortest sabotage trace, while the
   base graph changes from P * 3 * 8 * 10 states to P + 3 + 8 + 10 states.
   Every projection reads and writes only its own tuple. Each invariant uses
   only one tuple. The model has no fairness, liveness, views, or constraints.
   Select one projection per behavior and pin the other initial inputs.
   Keep all two-window interleavings inside providerVars.
   Run ProviderProfileSwitch.tla directly with Init/Next for cross-projection
   properties. This checker is for local safety only. The old product did not
   link import/reset projections to durable.
   Grounding: https://learntla.com/topics/optimization.html
   Measured base: 5,220,480 product states; 21,773 isolated states.
   Projection counts match before and after: provider 21,752, reset 3,
   import 8, mutation 10 (eight initial inputs, two admissible finished states).
   Invalid/unbound inputs cannot enable MutateProfile. All 15 sabotages fail
   on the same invariant and
   have the same shortest trace length. No model behavior inside a tuple
   changed. This preserves the listed local safety checks, not cross-tuple
   properties. The base and every sabotage pass their required gate result.
   resetFinishSafe was derived state; its predicate now reads stage and writer.
   Cost: about 20 minutes for source review and before/after checks.
*)
EXTENDS ProviderProfileSwitch
VARIABLE scenario
MCInit == /\ scenario \in {"provider","reset","import","mutation"}
          /\ Init
          /\ (scenario # "provider" => durable = Old)
          /\ (scenario # "mutation" => ~mutationStale /\ ~unboundMutation /\ ~invalidMutation)
MCNext == /\ UNCHANGED scenario
          /\ ((scenario = "provider" /\ ProviderNext /\ UNCHANGED <<resetVars,importVars,mutationVars>>)
           \/ (scenario = "reset" /\ ResetProtocol /\ UNCHANGED <<providerVars,importVars,mutationVars>>)
           \/ (scenario = "import" /\ ImportProtocol /\ UNCHANGED <<providerVars,resetVars,mutationVars>>)
           \/ (scenario = "mutation" /\ MutateProfile /\ UNCHANGED <<providerVars,resetVars,importVars>>))
MCSpec == MCInit /\ [][MCNext]_<<vars,scenario>>
====
