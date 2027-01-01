---- MODULE OpenAiCyberCatalog ----
\* Source: openAiNativeModels. Sinks: OpenAiNativeHandler.getModel and
\* createMessage for streamed requests with function tools, and normalizeUsage for cost.
\* Failure: the catalog lists an incompatible model or gives wrong image support,
\* a wrong context window, or wrong long-context prices or threshold.
\* Invariants: each listed model supports the request path and keeps its catalog values.
\* Expected: the old faults all fail the image check. The revised faults fail
\* only their target checks. The old catalog fails the compatibility check.
\* The MC module records catalog fixtures. TLC checks those fixtures.
\* PR #3234 review ratchet: 0 covered, 2 added, 4 gaps.
\* Finding 1 (gap): config setup. Each variant now changes one field or adds one model.
\* Finding 3 (gap): test coverage is a property of the test suite.
\* Finding 4 (gap): the changeset policy concerns repository files.
\* Finding 5 (gap): openai-gpt-6.2.spec.ts checks requests and costs on the handler.
\* Handler replay: above 272,000 tokens, an omitted Priority tier used the short rate.
\* Expected: tier sabotage fails when there is no tier in the request or response.
\* Results: the base config passes with one state. Each of seven fault configs
\* fails only its target invariant. TLC found no additional fixture errors.
\* Replay: the catalog test rejects the old ID and all five field faults.
\* The handler test failed above the threshold before the pricing fix and now passes.
\* Cost: about 4 seconds for the TLC gate and about 3 minutes for the review round.
EXTENDS Naturals
CONSTANTS CyberCatalog
VARIABLE model
Init == model \in DOMAIN CyberCatalog
Next == UNCHANGED model
ImagesOk(m) == IF m = "gpt-6.2-cyber" THEN ~CyberCatalog[m].images ELSE CyberCatalog[m].images
\* PR #3234 finding 2. The handler requires streaming and function calling.
CompatibleModelContract == model \in {"gpt-6-cyber"}
ImageContract == ImagesOk(model)
WindowContract == CyberCatalog[model].window = 1050000
\* PR #3234 finding 6. Standard rates apply through 272,000 input tokens.
ThresholdContract == CyberCatalog[model].threshold = 272000
LongContextContract ==
    /\ CyberCatalog[model].longMults = [input |-> "2x", output |-> "1.5x", writes |-> "2x", reads |-> "2x"]
    /\ CyberCatalog[model].longTiers = {"default"}
\* PR #3234 finding 5 replay. With no tier on the wire, bill at the default tier.
PricingTierContract == CyberCatalog[model].pricingTier = "default"
Spec == Init /\ [][Next]_model
====
