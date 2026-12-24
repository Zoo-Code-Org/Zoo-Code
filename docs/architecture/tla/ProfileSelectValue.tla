---- MODULE ProfileSelectValue ----
\* The context-management threshold-profile select is fed by the persisted
\* listApiConfigMeta. ProviderSettingsManager.listConfig maps a profile stored
\* without an id to `id: apiConfig.id || ""`; the schema keeps id optional, and
\* the only repair runs in the constructor's fire-and-forget initialize().
\* ContextManagementSettings renders each entry as SelectItem value={config.id}.
\* Failure: rendering the context-management threshold select feeds a
\* SelectItem an empty-string value, and Radix aborts the render (issue
\* #2207: "A <Select.Item /> must have a value prop that is not an empty
\* string").
\* Source: ProviderSettingsManager.listConfig. Sink: ContextManagementSettings
\* SelectItem value; the persisted write is updateGlobalState("listApiConfigMeta").
\* Invariant NoEmptySelectValue: no rendered select item has an empty value.
\* Invariant NoEmptyPersistedIds: once the producer has listed profiles, the
\* persisted meta carries no empty id (the webview filter cannot repair it).
\* The reader willManageContext({profileThresholds, currentProfileId}) is an
\* oracle: getCurrentProfileId finds the current profile by name and returns
\* its id, so an empty id keys no real profile and its threshold is
\* unaddressable.
\* Expectation written before the run: Unfixed and NoSinkGuard fail
\* NoEmptySelectValue on the cold-start stale shape; NoProducerRepair fails
\* NoEmptyPersistedIds on the first List.
\* Result (round 1): base 81 states, pass. Unfixed: NoEmptySelectValue
\* violated by the initial state. NoSinkGuard: NoEmptySelectValue violated by
\* the initial state (the poisoned meta renders before the first List; the
\* webview setup handler lists profiles while the constructor's initialize()
\* is still in flight). NoProducerRepair: NoEmptyPersistedIds violated after
\* the first List. All as expected. (An earlier draft header claimed 2,178
\* states; TLC never ran before that session died. The numbers here are
\* measured.)
\* Round 2 (PR #2882 review): CodeRabbit showed MintShape's uniqueness
\* quantifier includes n = m, so no assignment satisfied it and the fixed
\* producer never ran — the round-1 base pass was vacuous (probe invariant
\* ~listRan held). Fix: uniqueness now quantifies over distinct pairs, and
\* List writes the repaired mapping back to storedId so repeated lists are
\* idempotent, matching the persisted repair in the code. Re-measured: base
\* 93 states, pass, and the probe now fails (List runs). Sabotage polarity
\* unchanged: Unfixed and NoSinkGuard fail NoEmptySelectValue by the initial
\* state; NoProducerRepair fails NoEmptyPersistedIds after the first List.
\* Replay: seed secrets with an id-less profile; listConfig returns id ""
\* and the persisted meta poisons every later cold start.
\* Cost: TLC under 2 seconds per cfg. Agent time is not measured.
\* Review ratchet (PR #2882 round 1, 5 findings): 2 added — MintShape
\* distinctness (4818216043) and storedId persistence (4818216053); 1
\* covered — write-count demand (4818216062) is the idempotent repeat the
\* storedId update encodes; 2 gap — cross-process secrets coordination
\* (4818216066) is outside this single-storage model, the in-process fix is
\* the shared static lock; i18n interpolation assertion (4818216071) has no
\* spec content.

EXTENDS Naturals, FiniteSets

CONSTANTS Profiles,      \* the stored provider profiles
          StoredIds,     \* ids a stored profile can carry ("" = legacy shape)
          MintIds,       \* fresh ids the repair can mint
          ProducerMode,  \* "MintIds" (fixed) or "PassEmpty" (current code)
          SinkMode       \* "FilterEmpty" (fixed) or "RenderAll" (current code)

VARIABLES storedId, persisted, dispatched, listRan

Ids == StoredIds \cup MintIds

\* The repair keeps real ids, gives every empty id a fresh mint, and keeps all
\* ids distinct.
MintShape(s2) ==
    /\ \A n \in Profiles : storedId[n] /= "" => s2[n] = storedId[n]
    /\ \A n \in Profiles : storedId[n] = "" => s2[n] \in MintIds
    /\ \A n \in Profiles, m \in Profiles : n /= m => s2[n] /= s2[m]

\* One list pass: repair-and-persist under the fix, pass-through under the
\* current code. Matches updateGlobalState("listApiConfigMeta", listConfig()).
List ==
    /\ listRan' = TRUE
    /\ IF ProducerMode = "MintIds"
       THEN \E s2 \in [Profiles -> Ids] :
               /\ MintShape(s2)
               /\ storedId' = s2
               /\ persisted' = s2
               /\ dispatched' = s2
       ELSE /\ storedId' = storedId
            /\ persisted' = storedId
            /\ dispatched' = storedId

\* ContextProxy.initialize reloads the persisted meta into a session.
ColdStart == dispatched' = persisted
             /\ UNCHANGED <<storedId, persisted, listRan>>

Next == List \/ ColdStart

Init ==
    /\ storedId \in [Profiles -> StoredIds]
    /\ persisted \in [Profiles -> StoredIds]
    /\ dispatched = persisted
    /\ listRan = FALSE

Spec == Init /\ [][Next]_<<storedId, persisted, dispatched, listRan>>

TypeOK ==
    /\ storedId \in [Profiles -> Ids]
    /\ persisted \in [Profiles -> Ids]
    /\ dispatched \in [Profiles -> Ids]
    /\ listRan \in BOOLEAN

DispatchedValues == { dispatched[n] : n \in Profiles }

RenderedValues ==
    IF SinkMode = "FilterEmpty"
    THEN { v \in DispatchedValues : v /= "" }
    ELSE DispatchedValues

NoEmptySelectValue == \A v \in RenderedValues : v /= ""

NoEmptyPersistedIds == ~listRan \/ (\A n \in Profiles : persisted[n] /= "")

====
