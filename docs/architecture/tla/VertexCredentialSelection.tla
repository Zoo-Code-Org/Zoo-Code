---- MODULE VertexCredentialSelection ----
\* Source: parseVertexJsonCredentials classifies the inline value.
\* Sink: GeminiHandler and AnthropicVertexHandler select GoogleAuth inputs.
\* Failure: an unusable inline key hides the configured key file or changes
\* identity without a reported fallback.
\* Invariant: rejected inline credentials select the configured file when
\* present and report the chosen fallback.
\* Expect: base holds; accepting bad keys or hiding fallback fails.
\* Review ratchet: PR #2992 initial review adds key validity and fallback
\* diagnostic. Candidate review adds Gemini environment mode and accepts an
\* old service-account shape without type (1 covered, 2 added, 1 parser gap).
\* Cost: one bounded model and focused parser/provider tests.
\* Result: base 64 states passes; NoFallbackReport 41, NoGeminiPin 42,
\* NoInlinePrecedence 37 and NoKeyCheck 45 fail.

CONSTANT CheckKey, ReportFallback, PinGeminiMode, PreferInline

VARIABLES inline, keyFile, provider, enterprise, selected, reported
vars == <<inline, keyFile, provider, enterprise, selected, reported>>

Init ==
    /\ inline \in {"valid", "bad-key", "unsupported", "empty"}
    /\ keyFile \in BOOLEAN
    /\ provider \in {"gemini", "vertex"}
    /\ enterprise \in BOOLEAN
    /\ selected = "none"
    /\ reported = FALSE

Select ==
    /\ selected = "none"
    /\ selected' = IF (inline = "valid" /\ (PreferInline \/ ~keyFile)) \/ (inline = "bad-key" /\ ~CheckKey)
                    THEN "inline"
                    ELSE IF keyFile THEN "file"
                    ELSE IF provider = "vertex" THEN "adc" ELSE "api-key"
    /\ reported' = (ReportFallback /\ inline \in {"bad-key", "unsupported"})
    /\ UNCHANGED <<inline, keyFile, provider, enterprise>>

Next == Select
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ inline \in {"valid", "bad-key", "unsupported", "empty"}
    /\ keyFile \in BOOLEAN
    /\ provider \in {"gemini", "vertex"}
    /\ enterprise \in BOOLEAN
    /\ selected \in {"none", "inline", "file", "adc", "api-key"}
    /\ reported \in BOOLEAN

RejectedInlineUsesFile ==
    (selected # "none" /\ keyFile /\ inline \in {"bad-key", "unsupported"}) => selected = "file"

ValidInlinePrecedesFile ==
    (selected # "none" /\ keyFile /\ inline = "valid") => selected = "inline"

RejectedInlineReported ==
    (selected # "none" /\ inline \in {"bad-key", "unsupported"}) => reported

ApiKeyUsesGemini ==
    selected = "api-key" => (~enterprise \/ PinGeminiMode)
====
