\* Sources: OpenAiNativeHandler.buildRequestBody and
\* isOpencodeGoAnthropicFormatModel.
\* Sinks: the OpenAI Responses request body and the OpenCode Go wire format.
\* Expectation: the catalog-driven routing has no hidden reader. No defect is
\* expected from the model.
\* Failures: a GPT-6.2 Cyber request without the Daybreak program; an
\* access_programs field on an unrelated model; Claude Haiku 5.5 on the
\* oa-compat format; an unpriced cache write on a messages-format model.
\* Invariants: CyberDeclaresDaybreak, OtherOmitsProgram, HaikuUsesMessages,
\* MessagesCacheIsPriced.
\* Cost: about five agent minutes for the model and four TLC runs.
\* TLC: the fixed config checked six states. Each Variant cfg violated its
\* invariant, so no invariant is vacuous.
\* Replay: provider tests cover each sink (openai-gpt-6.2-cyber.spec.ts,
\* opencode-go.test.ts). TLC found no additional defect.

---- MODULE DecemberRequestRouting ----
EXTENDS Integers

CONSTANTS
    \* Sabotage switches. The fixed code sets each to TRUE for its own rule
    \* only; each Variant cfg flips one switch and must fail one invariant.
    SendCyberProgram,
    SendProgramForAllModels,
    RouteHaikuToMessages,
    PriceMessagesCache

VARIABLE request

NativeModels == {"gpt-6.2-cyber", "gpt-6.3-astra"}

GoMessagesModels == {"claude-haiku-5-5", "qwen4-max"}

GoCompatModels == {"glm-5.4", "kimi-k3.2-flash"}

NativeAccess(model) ==
    IF model = "gpt-6.2-cyber" /\ SendCyberProgram THEN "daybreak_red"
    ELSE IF SendProgramForAllModels THEN "daybreak_red"
    ELSE "none"

GoWireFormat(model) ==
    IF model \in GoMessagesModels /\ RouteHaikuToMessages THEN "messages"
    ELSE "oa-compat"

GoCachePrice(model) ==
    IF model \in GoMessagesModels /\ PriceMessagesCache THEN 2 ELSE 0

Init ==
    \/ \E model \in NativeModels:
        request = [kind |-> "native", model |-> model, access |-> NativeAccess(model)]
    \/ \E model \in (GoMessagesModels \union GoCompatModels):
        request = [
            kind |-> "go",
            model |-> model,
            wireFormat |-> GoWireFormat(model),
            cachePrice |-> GoCachePrice(model)
        ]

Next == UNCHANGED request

Spec == Init /\ [][Next]_request

CyberDeclaresDaybreak ==
    request.kind = "native" /\ request.model = "gpt-6.2-cyber"
        => request.access = "daybreak_red"

OtherOmitsProgram ==
    request.kind = "native" /\ request.model # "gpt-6.2-cyber"
        => request.access = "none"

HaikuUsesMessages ==
    request.kind = "go" /\ request.model = "claude-haiku-5-5"
        => request.wireFormat = "messages"

MessagesCacheIsPriced ==
    request.kind = "go" /\ request.wireFormat = "messages"
        => request.cachePrice > 0

====
