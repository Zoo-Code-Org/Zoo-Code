---- MODULE Claude56Requests ----
\* Sources are provider settings and the Claude 5.6 catalog.
\* Sinks are resolveBedrockRequestModelId and both handlers' createMessage.
\* BedrockRequestModel shows guidance when a bundled route is blocked.
\* Failure: Bedrock sends an unsupported geographic profile.
\* Failure: a provider sends incompatible thinking or ignores the Vertex output limit.
\* Failure: Bedrock advertises a TTL or checkpoint limit the handler does not support.
\* Expect the old geographic resolver to fail for EU and APAC.
\* The review preceded this spec. Account access and endpoint availability are outside it.
\* PR 3215 review ratchet: 0 covered, 6 added (#1 through #6), 9 gaps (#7 through #15).
\* Test structure and prose (#7 through #10, #14, #15) are reviewed directly.
\* Vertex endpoints and account permissions (#11 through #13) are operator prerequisites.
\* Replay: the old resolver failed seven geographic cases, including EU and APAC.
\* The first request test found explicit adaptive thinking for Vertex Sonnet with the control off.
\* The base model checked 144 states. The fault configurations failed as expected.
\* Cost: about five minutes to model and replay. TLC ran for about three seconds.
\* Follow-up review found bare requests, an unverified GovCloud ID, and missing guidance.
\* Follow-up ratchet: 0 covered, 3 added, 3 gaps (PR copy, evidence wording, and docs).
\* The hint returns a case. The UI test checks the translation key and setting labels.
\* The off case uses a US source region with both routing options off.
CONSTANT Boundary
VARIABLE source

Domain == [provider : {"bedrock", "vertex"}, model : {"sonnet", "opus"},
           route : {"us", "gov", "ca", "in", "eu", "apac", "global", "off", "govGlobal"},
           reasoning : BOOLEAN, override : BOOLEAN]
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == Boundary[source]

\* PR 3215 follow-up: require a profile and do not infer a GovCloud ID.
\* Global routing must be selected explicitly.
Profile ==
    source.provider = "bedrock" =>
        sink.profile = CASE source.route = "global" -> "global"
                          [] source.route \in {"us", "ca"} -> "us"
                          [] source.route \in {"gov", "govGlobal", "off"} -> "blocked"
                          [] source.route = "in" /\ source.model = "sonnet" -> "in"
                          [] OTHER -> "blocked"

InvalidRouteHasHint ==
    source.provider = "bedrock" =>
        sink.hint = CASE source.route \in {"gov", "govGlobal"} -> "govcloudArn"
                       [] source.route = "off" -> "enableInference"
                       [] source.route \in {"eu", "apac"} -> "enableGlobal"
                       [] source.route = "in" /\ source.model = "opus" -> "enableGlobal"
                       [] OTHER -> "none"

\* PR 3215 review #3 and #5.
Thinking ==
    /\ sink.thinking = (CASE source.reasoning -> "summarized"
                      [] source.provider = "vertex" /\ source.model = "sonnet" -> "adaptive"
                      [] OTHER -> "omitted")
    /\ (source.provider = "vertex" => ~sink.effort)

\* PR 3215 review #2 and #6.
OutputLimit ==
    /\ sink.limit = (IF source.override THEN 128000
                      ELSE IF source.reasoning THEN 16384 ELSE 8192)
    /\ sink.outputControl

\* PR 3215 review #4 and #6. The Bedrock UI must not advertise selectable TTL.
CacheMetadata ==
    source.provider = "bedrock" =>
        /\ ~sink.selectableTtl
        /\ sink.cachePoints = 4
        /\ sink.cacheFields = {"system", "messages", "tools"}
====
