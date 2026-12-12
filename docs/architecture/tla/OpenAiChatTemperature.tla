---- MODULE OpenAiChatTemperature ----
\* Source: OpenAiHandler.createMessage chat-completions request build (streaming
\* and non-streaming branches). Sink: the chat.completions.create payload.
\* Failure: a configured temperature is dropped, a model that rejects the
\* field still gets one, or an unset one is forced.
\* Failure: the deepseek-reasoner default is lost. One invariant is the
\* opposite of one failure.
\* Rules: Mirror, SupportsGuard, Passthrough, UnsetOmit, R1Default.
\* Scope: the standard chat-completions route. The o-series route, the
\* Responses API builder, and completePrompt are separate sinks.
\* Scope: OSeriesRecognition and ResponsesRequestParameters cover the first
\* two of those sinks.
\* completePrompt predates this rule and is not named by the issue.
\* Message conversion, tools, and max tokens are oracles. No parser is copied.
\* Unit gate: src/api/providers/__tests__/openai.spec.ts (streaming temperature
\* set and the new non-streaming mirror set).
\* Domain: values a user can really send. streaming picks one branch.
\* temperature models the shared custom setting: unset, explicit 0, custom.
\* Expected: the Unfixed cfg reproduces issue 454 (custom temperature dropped
\* with streaming off). The other three cfgs are regression guards.
\* Results: base cfg 36 states, pass. All four sabotage cfgs fail their
\* named invariant.
\* Results: the Unfixed cfg checks only CustomTemperatureReachesPayload.
\* The pre-fix rule also violates RequiredDefaultKept. TLC does not report it.
\* Results: the cfg narrows to the defect invariant for unambiguous
\* attribution.
\* Sequence: Unfixed cfg ran red before the code fix; the base cfg ran green
\* after the fix. TLC checks the model; the replay and tests carry the code claim.
\* Red gate: the six new non-streaming tests failed on the pre-fix code
\* (value cases only). All 532 tests in the file pass after the fix.
\* Dry run: two minor findings fixed pre-push (precedence matrix cells,
\* guard test strength). Closes stays per lane brief.
\* Round 2: split the header and cfg comments to the one-or-two-line rule.
\* Round 3: CR 2921. The model checks values, not comment length. Gap 1.
\* Round 4: the invariant-claim finding is covered. Gap 1, covered 1.
\* Cost: 36 states; each cfg runs in under 1 second.
\* Ratchet: 1 covered, 0 added, 1 gap (Round 2 length; Round 3 claim).
CONSTANT ParameterBoundary
VARIABLE source
Domain == [streaming : {"on", "off"},
           supportsTemperature : {"unset", "on", "off"},
           temperature : {"unset", "zero", "custom"},
           r1 : BOOLEAN]
ExpectedTemperature(s) ==
    IF s.supportsTemperature = "off" THEN "unset"
    ELSE IF s.temperature # "unset" THEN s.temperature
    ELSE IF s.r1 THEN "deepseek"
    ELSE "unset"
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == ParameterBoundary[source]
\* The mirror rule: both branches emit the same temperature decision.
TemperatureMirrored == sink.temperature = ExpectedTemperature(source)
\* A custom value reaches the payload in both branches.
CustomTemperatureReachesPayload ==
    source.supportsTemperature # "off" /\ source.temperature # "unset" =>
        sink.temperature = source.temperature
\* A model that rejects the field gets no value.
UnsupportedTemperatureOmitted ==
    source.supportsTemperature = "off" => sink.temperature = "unset"
\* An unset value stays unset, so the server default applies.
NoForcedTemperature ==
    source.temperature = "unset" /\ ~source.r1 => sink.temperature = "unset"
\* deepseek-reasoner keeps its required default when the user sets none.
RequiredDefaultKept ==
    source.supportsTemperature # "off" /\ source.temperature = "unset" /\ source.r1 =>
        sink.temperature = "deepseek"
====
