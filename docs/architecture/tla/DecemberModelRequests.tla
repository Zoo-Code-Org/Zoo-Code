\* Sources: ZAiHandler.createMessage and completePrompt select the GLM request path.
\* Sink: chat.completions.create must receive the GLM family parameters for Legal.
\* Sources: ThinkingBudget, Task.attemptApiRequestWithActiveApi, and
\* Task.handleContextWindowExceededError use getModelMaxOutputTokens.
\* Sink: MistralHandler.createMessage must send the same limit for the preview models.
\* Expect the reviewed code to omit the GLM parameters and ignore the Mistral limit.
\* TLC took less than one second per config. The fixed config checked six states.
\* Each unfixed config violated its invariant. Provider tests reproduced both failures.
\* The model found no additional defects. It checks payload fields and token limits.
\* PR #3166 review summary: #1 and #2 added. No review thread was posted.
\* Gaps: #3 and #4 are PR process. #5 is a catalog test. #6 and #7 are comments.
\* Ratchet: 0 covered, 2 added, 5 gaps.

---- MODULE DecemberModelRequests ----
EXTENDS Integers

CONSTANTS UseGlmPath, UseSharedLimit
VARIABLE request

PreviewLimit == 262144
DefaultLimit == 200000
Settings == {0, 32768, PreviewLimit, PreviewLimit + 1}
EffectiveLimit(setting) ==
    CASE setting = 0 -> DefaultLimit
      [] setting > PreviewLimit -> PreviewLimit
      [] OTHER -> setting

GlmParameters == {"thinking", "keep reasoning", "effort", "temperature"}
Init ==
    \/ \E entry \in {"chat", "completion"}:
        request = [provider |-> "Z.ai", entry |-> entry,
                   parameters |-> IF UseGlmPath THEN GlmParameters
                                  ELSE IF entry = "chat" THEN {"thinking"} ELSE {}]
    \/ \E setting \in Settings:
        request = [provider |-> "Mistral", setting |-> setting,
                   uiDefault |-> DefaultLimit, reserve |-> EffectiveLimit(setting),
                   limit |-> IF UseSharedLimit THEN EffectiveLimit(setting) ELSE PreviewLimit]

GlmLegalKeepsFamilyParameters ==
    request.provider = "Z.ai" => request.parameters = GlmParameters

MistralRequestMatchesBudget ==
    request.provider = "Mistral" =>
        /\ request.limit = request.reserve
        /\ (request.setting = 0 => request.limit = request.uiDefault)

Next == UNCHANGED request
Spec == Init /\ [][Next]_request
====
