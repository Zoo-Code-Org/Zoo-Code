---- MODULE McpDynamicLoadSettings ----
\* Source: the dynamic tool loading inputs in McpView. They write SettingsView cachedState.
\* Path: SettingsView.handleSubmit sends updateSettings. webviewMessageHandler validates each key and stores it.
\* Sink: ClineProvider.getStateToPostToWebview posts resolveMcpDynamicLoadSettings of the stored value.
\* Failure 1: the panel shows a saved value that the host dropped, so the runtime uses a different value.
\* Failure 2: the panel refuses a value that the schema accepts, for example the kill-switch searchTurns 0.
\* Invariant 1: RoundTrip. With no unsaved change, each shown value equals the effective stored value.
\* Invariant 2: ValidReachable. The panel accepts each value that the schema accepts.
\* Oracle: the schema. SchemaAccepts holds for an integer at or above the minimum of the key.
\* Scope: two keys. searchTurns has minimum 0 like threshold. initialK has minimum 1 like searchK.
\* Host readers of searchTurns are checked in McpToolSelectionLifecycle (SharedDefault). This file is the webview.
\* Expect: Raw and Omitted fail RoundTrip. NoZero fails ValidReachable. Fixed holds.
\* Expect: a null result for the fixed code. The UI uses the same schema as the host.
\* Assumption: React restores a controlled input after a rejected edit. So the panel shows Resolve of cachedState.
\* Result: Fixed holds in 150 states. Raw and Omitted fail RoundTrip. NoZero fails ValidReachable.
\* Result: null result for the fixed code. The first Fixed run failed TypeOK. It was a spec error, not a code defect.
\* False alarm: RoundTrip first compared the raw cache. Raw failed on -1 over an unset value, but the panel showed 3.
\* Result after that fix: Raw fails on -1 over a stored 0. The panel shows 3 and the host keeps 0.
\* Review PR 2779 round 1: 1 added (spec file, RoundTrip), 0 covered, 5 gap.
\*   Gap: McpView test mock, tooltip keyboard focus and 3 tooltip texts. No state or input expresses them.
\* Replay: parseInt in parseMcpDynamicLoadInput (Raw) fails 7 tests. A minimum of 1 (NoZero) fails 3 tests.
\* Replay: removal of initialK from handleSubmit (Omitted) fails the SettingsView save test.
\* Property test: McpDynamicLoadSettings.spec.tsx. Accepted values resolve to themselves. Rejected integers resolve to the default.
\* Finding: Save writes the shown default to storage. A later change to a default does not reach that user.
\*   Other SettingsView settings do the same. This change does not fix it.
\* Finding: the issue asks the panel to describe an embeddings ranker. createRanker returns only BM25 (#576).
\*   The panel and README describe BM25 only.
\* Cost: each TLC config takes under 1 second. Agent time was not measured.

EXTENDS Integers, TLC
\* Unset and Cleared are model values. Cleared is an empty input. parseInt gives NaN for it.
CONSTANTS Keys, Min, Default, Typed, Unset, Cleared, Variant
VARIABLES stored, cached, dirty, rejectedValid
vars == <<stored, cached, dirty, rejectedValid>>

SchemaAccepts(k, v) == v # Cleared /\ v >= Min[k]
UiAccepts(k, v) ==
    CASE Variant = "Raw" -> v # Cleared
      [] Variant = "NoZero" -> v # Cleared /\ v >= 1
      [] OTHER -> SchemaAccepts(k, v)
Sent == IF Variant = "Omitted" THEN Keys \ {"initialK"} ELSE Keys
\* resolveMcpDynamicLoadSettings. The host posts it and the panel renders it.
Resolve(k, v) == IF v # Unset /\ SchemaAccepts(k, v) THEN v ELSE Default[k]
Posted == [k \in Keys |-> Resolve(k, stored[k])]
\* PR 2779 thread 4732337414: compare the rendered value, not the raw cache.
Displayed == [k \in Keys |-> Resolve(k, cached[k])]

Init == /\ stored \in [Keys -> {Unset} \cup (Typed \ {Cleared})]
        /\ \A k \in Keys : IF stored[k] = Unset THEN TRUE ELSE SchemaAccepts(k, stored[k])
        /\ cached = Posted
        /\ dirty = FALSE
        /\ rejectedValid = FALSE

Edit(k, v) ==
    /\ IF UiAccepts(k, v)
       THEN /\ cached' = [cached EXCEPT ![k] = v]
            /\ dirty' = (dirty \/ cached[k] # v)
            /\ UNCHANGED rejectedValid
       ELSE /\ rejectedValid' = (rejectedValid \/ SchemaAccepts(k, v))
            /\ UNCHANGED <<cached, dirty>>
    /\ UNCHANGED stored

\* The host keeps the old value of a key that fails validation.
Save == /\ dirty
        /\ stored' = [k \in Keys |->
                        IF k \in Sent /\ SchemaAccepts(k, cached[k]) THEN cached[k] ELSE stored[k]]
        /\ dirty' = FALSE
        /\ UNCHANGED <<cached, rejectedValid>>

\* Reload and Discard both copy the posted state into cachedState.
Reload == /\ cached' = Posted
          /\ dirty' = FALSE
          /\ UNCHANGED <<stored, rejectedValid>>

Next == (\E k \in Keys, v \in Typed : Edit(k, v)) \/ Save \/ Reload
Spec == Init /\ [][Next]_vars

Shown == Typed \cup {Default[k] : k \in Keys}
TypeOK == /\ stored \in [Keys -> {Unset} \cup Shown]
          /\ cached \in [Keys -> Shown]
          /\ dirty \in BOOLEAN
          /\ rejectedValid \in BOOLEAN
RoundTrip == ~dirty => Displayed = Posted
ValidReachable == ~rejectedValid
====
