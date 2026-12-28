---- MODULE BedrockClaude52 ----
\* Source: model selection, global inference, and reasoning settings.
\* Sinks: AwsBedrockHandler.getModel and createMessage.
\* Failure: a 5.2 model loses global routing or sends invalid thinking fields.
\* Invariants: GlobalProfile and AdaptiveOnly.
\* PR 3143 review in chat: 0 covered, 2 added (#3 and #4).
\* Expectation: the model passes. Omitting either rule fails its invariant.
\* The review preceded the spec. The AWS SDK and model access are outside the model.
\* Cost: about one minute to model and replay. TLC checked eight states.
\* The base passed and both fault configs failed.
\* Bedrock tests caught removal of the global profile and reasoning support for Mythos.
\* No new defect or false alarm was found. Catalog metadata is checked by Vitest.
CONSTANT RequestBoundary
VARIABLE source

Models == {"fable52", "mythos52"}
Domain == [model : Models, global : BOOLEAN, reasoning : BOOLEAN]
Init == source \in Domain
Next == UNCHANGED source
Spec == Init /\ [][Next]_source
sink == RequestBoundary[source]

GlobalProfile == sink.globalProfile = source.global
AdaptiveOnly ==
    /\ sink.thinking = (IF source.reasoning THEN "adaptive" ELSE "omitted")
    /\ ~sink.temperature
====
