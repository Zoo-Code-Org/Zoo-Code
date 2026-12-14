---- MODULE DeepSeekCatalogAlignment ----
(* Subsystem: DeepSeek model catalogs -- the settings picker list and the
   model-availability validation list.
   Source 1: getStaticModelsForProvider in
   webview-ui/src/components/settings/utils/providerModelConfig.ts. For
   DeepSeek it returns the static deepSeekModels map from
   packages/types/src/providers/deepseek.ts. That map includes
   deepseek-flash.
   Source 2: getDeepSeekModels in src/api/providers/fetchers/deepseek.ts.
   It builds the router catalog from the DeepSeek /models response only.
   Sink: validateDynamicProviderModelId in webview-ui/src/utils/validate.ts.
   For a dynamic provider it rejects a selected model that is absent from
   the router catalog when that catalog holds more than one model.

   Failures (issue 1876):
   F1. A model shown in the picker is rejected by validation, so the user
       cannot select it.
   F2. A model in neither the static map nor the fetched catalog slips
       past validation and fails later at the API call.
   Note: a model that stays in the static map passes validation by
   design. Retiring a DeepSeek model now means removing it from the
   static map; /models alone no longer retires it.

   Expectation before the run: TLC finds the F1 state. The picker catalog
   holds deepseek-flash. The router catalog holds deepseek-v4-flash and
   one more model, but not deepseek-flash. Validation rejects the pick.

   Model: a stateless reader model. Init picks one catalog state per
   reader. FetchedIds models the /models response ids. PickedIds models
   the ids getStaticModelsForProvider returns. ValidatedIds models the
   ids validation accepts. AlignmentMode selects the fix mechanism:
   "fetched-only" reproduces the pre-fix code; "union" models the fix.
   The /models parser and the settings store stay oracles.

   Invariants (each is the opposite of one failure):
   PickedModelsAreValid -- F1: every picker model passes validation.
   SingleModelCatalogSkipsCheck -- shape assertion: a single-model router
   catalog accepts every picker model. It documents the guard; the union
   mode never produces a single-model catalog, so no cfg can falsify it.
   UnknownModelRejected -- F2 opposite: a model in neither catalog is
   still rejected when the router catalog holds more than one model.

   Sabotage: FetchedOnly sets AlignmentMode = "fetched-only" and must fail
   PickedModelsAreValid only.

   Results (2026-12-14, TLC 1.7.4): base cfg passes with 64 distinct
   states. FetchedOnly fails PickedModelsAreValid with the picker holding
   four models and validation accepting only the two fetched ones. Replay:
   the pre-fix fetcher test fails (deepseek-flash is undefined) and the
   pre-fix validation test fails with modelAvailability; both pass after
   the fix. Null result: no other dynamic provider merges a static picker
   map (Friendli prefers the fetched catalog on both readers).
   Ratchet: 0 covered, 0 added, 0 gap (initial version).
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS ApiIds
CONSTANT  AlignmentMode

VARIABLES apiIds, pickedIds, validatedIds
vars == <<apiIds, pickedIds, validatedIds>>

StaticIds == {"deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v4-flash-vision-exp"}

(* fetched-only: the pre-fix readers. union: the fix merges statics. *)
EffectiveIds == IF AlignmentMode = "union" THEN apiIds \cup StaticIds ELSE apiIds

PickedModelsAreValid == StaticIds \subseteq validatedIds
SingleModelCatalogSkipsCheck ==
    \A m \in StaticIds : Cardinality(EffectiveIds) > 1 \/ m \in validatedIds
UnknownModelRejected == "typo-model" \notin validatedIds \/ Cardinality(EffectiveIds) <= 1

TypeOK ==
    /\ apiIds \subseteq ApiIds
    /\ pickedIds = StaticIds
    /\ validatedIds \subseteq ApiIds \cup StaticIds \cup {"typo-model"}

ValidationIds(catalog) ==
    IF Cardinality(catalog) > 1
    THEN catalog
    ELSE ApiIds \cup StaticIds \cup {"typo-model"}

Init ==
    /\ apiIds \in SUBSET ApiIds
    /\ pickedIds = StaticIds
    /\ validatedIds = ValidationIds(EffectiveIds)

Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars
====
