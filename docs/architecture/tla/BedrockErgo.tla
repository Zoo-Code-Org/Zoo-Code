---- MODULE BedrockErgo ----
\* Sources: inference settings, validateApiConfiguration, and validateApiConfigurationExcludingModelErrors.
\* Sinks: handler construction, Save, createMessage, and completePrompt. Both request methods share one model entry.
\* Failures: unsupported routing, Global without consent, constructor rejection, and saving invalid settings.
\* Invariants: SupportedProfile, GlobalConsent, ConstructorSafe, and SaveRejectsInvalid.
\* Scope: dropdown settings and foundation-model aliases. An explicit profile ARN supplies routing consent.
\* AWS acceptance is an input: US and Global profiles are supported. Transport is outside this model.
\* Review: PR #2815, supplied summaries, no thread URLs. Added: 4; covered: 1; gap: 4.
\* Gaps: registry facts, picker availability, test quality, and ARN identification need code tests and review.
\* Removed GlobalVisible and PublishedValues because they checked only config constants.
\* The review preceded the first invariants. The blind-first step was not possible.
\* Replay: constructor and request mutations each failed 32 tests; removing Save validation failed 34 tests.
\* Expected before this cleanup: merging equal request entries preserves all five defect witnesses.
\* Region classes preserve US, unsupported geography, and no prefix. Code tests retain real regions and both methods.
\* Result: 36 states pass, down from 48. All five defect configs still fail. No new defect was found.
\* Cost: about 20 minutes for earlier work; one minute for this cleanup. TLC takes about two seconds.
\* Focused tests: 229 Bedrock and 130 validation tests pass. Both real request methods remain covered.
\* This model checks the routing abstraction. It does not prove implementation correspondence or code correctness.
\* ARN review expectation: shared helpers preserve foundation aliases and bypass explicit profiles.
\* ARN identification stays outside the model. All 130 validation tests pass, including both ARN paths.
\* ARN review result: no new defect. Lint, webview types, and all TLC configs pass as expected. Cost: about one minute.
EXTENDS TLC
CONSTANT RoutingFixed, ConsentGuard, ConstructorGuard, SaveGuard, RequestGuard
VARIABLE input
Inputs == [region : {"us", "unsupported", "other"}, global : BOOLEAN, cross : BOOLEAN, entry : {"construct", "save", "request"}]
Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input
UsProfileAllowed == input.cross /\ input.region = "us"
Profile == IF RoutingFixed THEN
              IF input.global THEN "global"
              ELSE IF UsProfileAllowed THEN "us"
              ELSE IF ConsentGuard THEN "reject" ELSE "global"
           ELSE IF input.cross /\ input.region # "other" THEN input.region ELSE "bare"
Outcome == IF input.entry = "construct" THEN
               IF ConstructorGuard /\ Profile = "reject" THEN "error" ELSE "ready"
           ELSE IF input.entry = "save" /\ ~SaveGuard THEN "saved"
           ELSE IF input.entry = "request" /\ ~RequestGuard /\ Profile = "reject" THEN "bare"
           ELSE Profile
SupportedProfile == input.entry = "request" => Outcome \in {"us", "global", "reject"}
GlobalConsent == Outcome = "global" => input.global
ConstructorSafe == input.entry = "construct" => Outcome = "ready"
SaveRejectsInvalid == input.entry = "save" /\ ~input.global /\ ~UsProfileAllowed
                      => Outcome = "reject"
====
