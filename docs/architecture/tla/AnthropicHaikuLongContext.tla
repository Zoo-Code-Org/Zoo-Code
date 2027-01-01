---- MODULE AnthropicHaikuLongContext ----
\* Source: anthropicModels["claude-haiku-5-5"]. Sink: calculateApiCostAnthropic
\* and its applyLongContextPricing step in src/shared/cost.ts.
\* Failure: the catalog gives a wrong tier threshold or wrong multipliers, so a
\* request over Anthropic's 100,000-token prompt threshold bills at standard
\* rates (under-billing), or a request at or below the threshold bills at tier
\* rates (over-billing).
\* Invariants: the catalog keeps the documented threshold and 5x multipliers,
\* and every modeled request bills at the official Anthropic rate table.
\* The official table is the oracle. Rate equality implies cost equality
\* because cost is linear in the rates.
\* Expected: the base config passes. Each fault config fails only its target
\* check. Results: the base config passes with four states, one per request.
\* The threshold fault breaks ThresholdContract. The multiplier fault breaks
\* ThresholdContract first, because it asserts the 5x values. The rates fault
\* breaks TieredBillingContract through the 1h write rate. TLC found no other
\* faults.
\* Replay: the catalog contract test and the Anthropic cost test check the same
\* values on the real code. The cost test bills a 110,000-token prompt with
\* both write TTLs and one prompt at exactly 100,000 tokens.
\* Cost: about 3 seconds for the TLC gate.
EXTENDS Naturals
CONSTANTS HaikuCatalog, Requests
VARIABLES request

Init ==
    /\ request \in Requests

Next ==
    /\ UNCHANGED request

\* The applied rates mirror applyLongContextPricing: base rates below or at the
\* threshold, base times the multipliers above it.
AppliedRates(r) ==
    IF r.totalInput <= HaikuCatalog.threshold
        THEN HaikuCatalog.base
        ELSE [input |-> HaikuCatalog.base.input * HaikuCatalog.mult.input,
              output |-> HaikuCatalog.base.output * HaikuCatalog.mult.output,
              writes5m |-> HaikuCatalog.base.writes5m * HaikuCatalog.mult.writes,
              writes1h |-> HaikuCatalog.base.writes1h * HaikuCatalog.mult.writes,
              reads |-> HaikuCatalog.base.reads * HaikuCatalog.mult.reads]

\* Official Claude Haiku 5.5 rates in $0.001 per MTok, scaled by 1000 to keep
\* integer arithmetic: input $0.1, output $0.5, 5m write $0.125, 1h write $0.2,
\* read $0.01. Prompts over 100,000 tokens pay five times every rate.
OfficialRates(r) ==
    IF r.totalInput <= 100000
        THEN [input |-> 100, output |-> 500, writes5m |-> 125, writes1h |-> 200, reads |-> 10]
        ELSE [input |-> 500, output |-> 2500, writes5m |-> 625, writes1h |-> 1000, reads |-> 50]

ThresholdContract ==
    /\ request \in Requests
    /\ HaikuCatalog.threshold = 100000
    /\ HaikuCatalog.mult = [input |-> 5, output |-> 5, writes |-> 5, reads |-> 5]

TieredBillingContract ==
    AppliedRates(request) = OfficialRates(request)

PromptSumContract ==
    request.totalInput = request.input + request.writes + request.reads

Spec ==
    Init /\ [][Next]_request
====
