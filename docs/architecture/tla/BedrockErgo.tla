---- MODULE BedrockErgo ----
\* Sources: inference settings, validateApiConfiguration, and validateApiConfigurationExcludingModelErrors.
\* Sinks: handler construction, Save, createMessage, and completePrompt. Both request methods share one model entry.
\* Failures: unsupported routing, Global without consent, constructor rejection, and saving invalid settings.
\* Invariants: SupportedProfile, GlobalConsent, ConstructorSafe, and SaveRejectsInvalid.
\* Scope: aliases, explicit profiles, and opaque ARNs. ARN parsing is an input oracle.
\* AWS acceptance is an input: US and Global profiles are supported. Transport is outside this model.
\* Review: PR #2815 supplied findings. Covered: 2; added: 2; gap: 14.
\* Added: SaveRequestAgree and PriceAgreement. Covered: findings 2 and 7, alias routing and explicit profile consent.
\* Gaps: findings 4-6 and 8-18 need code tests or review, including opaque prices and telemetry.
\* The review preceded these invariants. The blind-first step was not possible.
\* Expected: selected regions cause Save disagreement. Registry prices cause reader disagreement.
\* Property test: validate.spec.ts ARN matrix and useSelectedModel.spec.ts Ergo price matrix.
\* Gate: check.sh BedrockErgo and focused provider, validation, and hook tests.
\* Result: fixed config passes. Each defect config fails. Region and price replays fail on the original code.
\* Findings: the review defects recur. No new defect or false alarm was found. Cost: about 20 minutes.
\* Refactor expectation: one resolver preserves routing, rejection, and prices for each reader.
\* Refactor failures: changing explicit routes or treating opaque estimates as a known profile.
\* Refactor invariants: ExplicitRoutePreserved, OpaqueProfileUnknown, and ExpectedPrices.
\* Refactor property test: bedrock-ergo.test.ts route and price matrices.
\* Refactor result: fixed config passes. All eight defect configs fail. No new defect was found.
\* Replay: overriding explicit ARNs fails 10 resolver cases. Ignoring ARN regions fails 35 cases.
\* Simplification: merge non-US classes. States fall from 324 to 216. Every defect witness remains.
\* Refactor cost: about ten minutes. This model does not prove the code correct.
EXTENDS TLC
CONSTANT RoutingFixed, ConsentGuard, ConstructorGuard, SaveGuard, RequestGuard, SaveRegionFixed, SharedPrices, PreserveArn
VARIABLE input
Inputs == {i \in [region : {"us", "nonUs"}, global : BOOLEAN, cross : BOOLEAN,
                     arnRegion : {"none", "us", "nonUs"}, kind : {"alias", "profile", "opaque"},
                     namedProfile : {"us", "global", "unknown"}, entry : {"construct", "save", "request"}] :
            (i.kind = "profile" /\ i.namedProfile # "unknown" /\ i.arnRegion # "none") \/
            (i.kind = "opaque" /\ i.namedProfile = "unknown" /\ i.arnRegion # "none") \/
            (i.kind = "alias" /\ i.namedProfile = "unknown")}
Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input
EffectiveRegion == IF input.arnRegion = "none" THEN input.region ELSE input.arnRegion
ReaderRegion == IF input.entry = "save" /\ ~SaveRegionFixed THEN input.region ELSE EffectiveRegion
UsProfileAllowed == input.cross /\ ReaderRegion = "us"
ExpectedProfile == IF input.kind = "profile" THEN input.namedProfile
                   ELSE IF input.kind = "opaque" THEN "unknown"
                   ELSE IF input.global THEN "global"
                   ELSE IF input.cross /\ EffectiveRegion = "us" THEN "us" ELSE "reject"
Profile == IF PreserveArn /\ input.kind # "alias" THEN
              IF input.kind = "profile" THEN input.namedProfile ELSE "unknown"
           ELSE IF RoutingFixed THEN
              IF input.global THEN "global"
              ELSE IF UsProfileAllowed THEN "us"
              ELSE IF ConsentGuard THEN "reject" ELSE "global"
           ELSE IF input.cross THEN input.region ELSE "bare"
PriceFor(profile) == IF profile = "us" \/ (profile = "unknown" /\ EffectiveRegion = "us")
                     THEN "us" ELSE "global"
HandlerPrice == PriceFor(Profile)
ViewPrice == IF SharedPrices THEN PriceFor(Profile) ELSE "global"
Outcome == IF input.entry = "construct" THEN
               IF ConstructorGuard /\ Profile = "reject" THEN "error" ELSE "ready"
           ELSE IF input.entry = "save" /\ ~SaveGuard THEN "saved"
           ELSE IF input.entry = "request" /\ ~RequestGuard /\ Profile = "reject" THEN "bare"
           ELSE Profile
SupportedProfile == input.entry = "request" => Outcome \in {"us", "global", "reject", "unknown"}
GlobalConsent == input.kind = "alias" /\ Outcome = "global" => input.global
ConstructorSafe == input.entry = "construct" => Outcome = "ready"
SaveRejectsInvalid == input.entry = "save" /\ input.kind = "alias" /\ ~input.global /\ ~UsProfileAllowed
                      => Outcome = "reject"

SaveRequestAgree == input.entry = "save" => Outcome = ExpectedProfile
PriceAgreement == ViewPrice = HandlerPrice
ExplicitRoutePreserved == input.kind = "profile" /\ input.entry = "request" => Outcome = input.namedProfile
OpaqueProfileUnknown == input.kind = "opaque" /\ input.entry = "request" => Outcome = "unknown"
ExpectedPrice == IF ExpectedProfile = "us" \/ (input.kind = "opaque" /\ EffectiveRegion = "us")
                 THEN "us" ELSE "global"
ExpectedPrices == HandlerPrice = ExpectedPrice /\ ViewPrice = ExpectedPrice
====
