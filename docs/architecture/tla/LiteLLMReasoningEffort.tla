---- MODULE LiteLLMReasoningEffort ----
\* Sources: getLiteLLMModels, litellmDefaultModelInfo, getReasoningEffort, and shouldUseReasoningEffort.
\* Sink: the reasoning_effort field of the LiteLLM request options.
\* Sink: the ThinkingBudget gate. The UI value reaches the request only when both sides agree.
\* Failure: a LiteLLM user sets an effort, but no request field carries it.
\* Failure: a model carries an effort silently, but no user control can change it.
\* Failure: a turn-off choice sends an effort value to the gateway.
\* Failure: an unsupported effort value reaches the gateway without a capability check.
\* Invariant: WiredEffortReachesRequest (the setting reaches the request).
\* Invariant: NoSilentEffort (a sent effort has a visible control).
\* Invariant: DisableOmitsEffort (a turn-off choice omits the field).
\* Invariant: OnlySupportedSent (a sent effort is in the capability set).
\* Expected before the run: unfixed constants fail WiredEffortReachesRequest.
\* Expected result: the base config passes. Each sabot_test config fails its named invariant.
\* Result: the base config passes with 28 distinct states. Each sabot_test config fails its named invariant.
\* Probe: pass. DisableOmitsEffort never fails by construction. It locks the disable rule for reviews.
\* Review: 0 covered, 0 added, 0 gaps. No review round has run yet.
\* Cost: about 15 minutes of agent work, with the pre-ship fixes. The agent wrote this paragraph after the run.
CONSTANT FetcherAdvertises, DefaultAdvertises, HandlerHonorsCapability
VARIABLE input
Efforts == {"low", "medium", "high", "xhigh", "max"}
Models == {"ordinary", "astra"}
Inputs == [model : Models, configured : Efforts \cup {"disable", "unset"},
           enabled : BOOLEAN]
Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input

\* The fetcher and the default info each advertise the capability to one reader.
\* The handler reads the fetched catalog. The UI reads the default info on a miss.
AdvertisedFetcher(model) == IF model = "astra" THEN TRUE ELSE FetcherAdvertises
AdvertisedDefault(model) == IF model = "astra" THEN TRUE ELSE DefaultAdvertises

\* An ordinary model has no capability, no required effort, and no array.
\* The special model has the full capability and a required default effort.
SupportedFetcher(model) == IF AdvertisedFetcher(model) THEN Efforts ELSE {}
SupportedDefault(model) == IF AdvertisedDefault(model) THEN Efforts ELSE {}

\* The settings control shows only when the default info has the capability.
ControlShown == SupportedDefault(input.model) /= {}

\* The builder sends the configured effort only with fetched capability support.
\* The required default applies only when the builder sends no configured effort.
FallbackValue == IF input.model = "astra" THEN "medium" ELSE "none"
SentFixed == IF input.configured \in SupportedFetcher(input.model) /\ input.configured /= "disable" /\ input.enabled
             THEN input.configured ELSE FallbackValue
SentSabotage == IF input.configured \in Efforts /\ input.enabled
                THEN input.configured ELSE FallbackValue
Sent == IF HandlerHonorsCapability THEN SentFixed ELSE SentSabotage

WiredEffortReachesRequest == (input.configured \in Efforts /\ input.enabled) => Sent = input.configured
NoSilentEffort == Sent /= "none" /\ input.model = "ordinary" => ControlShown
DisableOmitsEffort == input.configured = "disable" /\ input.model = "ordinary" => Sent = "none"
OnlySupportedSent == Sent /= "none" => Sent \in SupportedFetcher(input.model) \cup {"medium"}

TypeOK == input \in Inputs
====
