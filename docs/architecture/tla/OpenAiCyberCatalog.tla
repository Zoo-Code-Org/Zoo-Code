---- MODULE OpenAiCyberCatalog ----
\* Source: openAiNativeModels in packages/types/src/providers/openai.ts. Sink: the native
\* OpenAI handler's getModel and createMessage, which serve the Responses API only.
\* Failure: a Cyber selection shows image input on the text-only GPT-6.2 Cyber, loses
\* its 1.05M context window, or loses the published long-context rates above 272K
\* input tokens on the default service tier.
\* Invariant: each Cyber entry retains its recorded Daybreak catalog contract.
\* Expected: no new code failure. Static fixtures replace the artificial read transition.
\* Timing: the invariants were written before any review of this change. No review
\* thread exists yet, so no finding is covered, added, or a gap.
\* No extra code coverage is claimed. The trial policy requires this contract record.
\* The MC module records catalog fixtures. It does not extract values from TypeScript.
\* Handler tests check the real code. This model checks only the recorded contract.
\* Replay: wrong window, wrong long-context multipliers, wrong tier set, and an image
\* flag on the text-only model each fail the OpenAI native models test.
\* The real-code property matrix covers models, effort levels, prices, and transports.
\* Simplification: fixed passes with 2 initial states. All four fault configs fail an
\* initial-state invariant.
\* Results: the fixed config passes with 2 states. Each fault config fails one invariant.
\* Cost: five TLC runs took under 1 second each. Agent work took about 5 minutes.
EXTENDS Naturals
CONSTANTS CyberCatalog
VARIABLE model
Init == model \in DOMAIN CyberCatalog
Next == UNCHANGED model
ImagesOk(m) == IF m = "gpt-6.2-cyber" THEN ~CyberCatalog[m].images ELSE CyberCatalog[m].images
ImageContract == ImagesOk(model)
WindowContract == CyberCatalog[model].window = 1050000
LongContextContract ==
    /\ CyberCatalog[model].longMults = [input |-> "2x", output |-> "1.5x", writes |-> "2x", reads |-> "2x"]
    /\ CyberCatalog[model].longTiers = {"default"}
Spec == Init /\ [][Next]_model
====
