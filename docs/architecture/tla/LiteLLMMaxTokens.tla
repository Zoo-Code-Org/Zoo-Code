---- MODULE LiteLLMMaxTokens ----
EXTENDS Naturals
\* Source: getLiteLLMModels ModelInfo and the modelMaxTokens profile setting.
\* Sink: LiteLLMHandler createMessage and completePrompt request caps.
\* Failure: the request cap equals the model's context window, so the proxy
\* rejects the request, because prompt and output exceed the window.
\* Failure: a positive override below the window is not the cap the request
\* sends, so the user cannot override the reported limit.
\* Rules: SentCapBelowWindow, OverrideHonored.
\* LiteLLM proxies often report max output equal to the context window. The
\* resolver then sends no cap, and the backend applies its own default.
\* The parameter name (max_tokens or max_completion_tokens) is an oracle.
\* PR 2665 owns that name choice; this spec models the cap value only.
\* Expected: the base config passes in about 12 states.
\* Expected: NoWindowGuard fails SentCapBelowWindow on the mirror trace.
\* Expected: IgnoreOverride fails OverrideHonored on the valid-override trace.
\* Gate: the base config passes in 6 states. NoWindowGuard fails
\* SentCapBelowWindow on the mirror trace (override unset, output = window).
\* IgnoreOverride fails OverrideHonored on the valid-override trace. Each
\* sabotage fails exactly its named invariant. Cost: about 1 agent minute;
\* all three configs run in seconds.
\* Findings: the NoWindowGuard trace is the reported bug. No other rule was
\* violated in the base run. Null result beyond the pinned failures.
\* Ratchet: 0 covered, 2 added, 0 gap. Unit gate:
\* litellm-max-tokens.spec.ts and lite-llm.spec.ts (max output resolution).
CONSTANT RequestBoundary
VARIABLE source
Domain == [window : {100}, proxyMaxOutput : {100, 60}, override : {0, 80, 150}]
NoCap == 0
OverrideCap(s) == IF s.override > 0 THEN s.override ELSE NoCap
Candidate(s) == IF OverrideCap(s) > 0 THEN OverrideCap(s) ELSE s.proxyMaxOutput
SentCap(s) == IF s.window > 0 /\ Candidate(s) >= s.window THEN NoCap ELSE Candidate(s)
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == RequestBoundary[source]
SentCapBelowWindow == sink.cap = NoCap \/ sink.cap < source.window
OverrideHonored == ~(source.override > 0 /\ source.override < source.window) \/ sink.cap = source.override
====
