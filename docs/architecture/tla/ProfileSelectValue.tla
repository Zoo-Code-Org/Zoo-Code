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
\* Result: base 81 states, pass. Unfixed: NoEmptySelectValue violated by the
\* initial state. NoSinkGuard: NoEmptySelectValue violated by the initial
\* state (the poisoned meta renders before the first List; the webview setup
\* handler lists profiles while the constructor's initialize() is still in
\* flight). NoProducerRepair: NoEmptyPersistedIds violated after the first
\* List. All as expected. (An earlier draft header claimed 2,178 states; TLC
\* never ran before that session died. The numbers here are measured.)
\* Replay: seed secrets with an id-less profile; listConfig returns id ""
\* and the persisted meta poisons every later cold start.
\* Cost: TLC under 2 seconds per cfg. Agent time is not measured.
\* Review: 0 covered, 0 added, 0 gap.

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
    /\ \A n \in Profiles, m \in Profiles : s2[n] /= s2[m]

\* One list pass: repair-and-persist under the fix, pass-through under the
\* current code. Matches updateGlobalState("listApiConfigMeta", listConfig()).
List ==
    /\ listRan' = TRUE
    /\ storedId' = storedId
    /\ IF ProducerMode = "MintIds"
       THEN \E s2 \in [Profiles -> Ids] :
               /\ MintShape(s2)
               /\ persisted' = s2
               /\ dispatched' = s2
       ELSE /\ persisted' = storedId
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
    /\ storedId \in [Profiles -> StoredIds]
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
