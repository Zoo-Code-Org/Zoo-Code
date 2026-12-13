---- MODULE ChatAskStreaming ----
\* Models the webview chat panel's last-ask processing (ChatView.tsx) while the
\* host streams a tool ask, plus the streaming derivation that reads the last
\* api_req_started cost, plus the auto-approval limit warning render
\* (AutoApprovedRequestLimitWarning.tsx). Source: a state push that delivers a
\* partial ask with truncated JSON text (StreamToken), an api_req_started push
\* (PushApiReq), or a warning render with a stale text (RenderWarning).
\* Sink: the parse of the pushed text that feeds the approval buttons, the
\* streaming flag, and the warning wording. Malformed text = a truncated JSON
\* prefix, an empty text, or a corrupt warning text.
\* Failure: an error in the post-send state path or the warning render crashes
\* the chat panel to a blank screen, losing the visible conversation.
\* Invariant PanelStaysUp: no reachable push or render takes the panel down.
\* Guarded code parses with a fallback (safeJsonParse default), so malformed
\* text yields the default buttons or wording and the panel stays up. The
\* unguarded parse throws on truncated, empty, or corrupt text.
\* Sabotage cfgs: .NoToolGuard fails via StreamToken; .NoCostGuard fails via
\* PushApiReq (an empty text); .NoWarningGuard fails via RenderWarning.
\* Cost: the base run reaches 16 distinct states, the sabotage runs 2, 4 and
\* 6; each run takes under 5 seconds. The corrupt kind adds four states.
\* Findings: on the unfixed tree the sabotage runs reproduce the crash the
\* issue reports; the base run holds once the parse guards exist.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).
\* Extension for issue 1335 (stacked on the 1954 spec): the warning render is
\* the same failure shape on a different sink. The host emits valid warning
\* JSON today, so the malformed case is a stale or corrupt persisted text.
\* Expected before the run: the sabotage run fails on a corrupt text, the
\* base run holds. Result: confirmed. Base passes in 16 states; the warning
\* sabotage run fails PanelStaysUp in 6 states.

EXTENDS Naturals

CONSTANTS MaxTokens, ParseGuard(_, _), CostGuard(_), WarningGuard(_)

VARIABLES tokens, costKind, panelUp
vars == <<tokens, costKind, panelUp>>

CostKinds == {"none", "nocost", "withcost", "corrupt"}

Init == /\ tokens = 0
        /\ costKind = "none"
        /\ panelUp = TRUE

\* The host streams one token of the tool ask per push. Only the full token
\* count is valid JSON; every prefix is a malformed string a parse can throw on.
StreamToken == /\ tokens < MaxTokens
               /\ tokens' = tokens + 1
               /\ panelUp' = ParseGuard("tool", tokens + 1)
               /\ UNCHANGED <<costKind>>

\* The ask completes: the whole JSON object arrives in one push.
FinishAsk == /\ tokens < MaxTokens
             /\ tokens' = MaxTokens
             /\ panelUp' = ParseGuard("tool", MaxTokens)
             /\ UNCHANGED <<costKind>>

\* An api_req_started push drives the streaming flag. "none" is an empty text,
\* the reachable malformed case; "nocost" and "withcost" are valid JSON.
\* "corrupt" is not an api_req_started text; PushApiReq keeps its old domain.
PushApiReq(k) == /\ k /= "corrupt"
                 /\ costKind' = k
                 /\ panelUp' = CostGuard(k)
                 /\ UNCHANGED <<tokens>>

\* A warning render parses the message text for the count and kind. "corrupt"
\* is a stale or damaged persisted text; "withcost" and "nocost" stand for
\* the two valid warning payloads. The parse shares the cost kind variable.
RenderWarning(k) == /\ costKind' = k
                    /\ panelUp' = WarningGuard(k)
                    /\ UNCHANGED <<tokens>>

Next == StreamToken \/ FinishAsk \/ (\E k \in CostKinds : PushApiReq(k))
        \/ (\E k \in {"corrupt", "withcost", "nocost"} : RenderWarning(k))

Spec == Init /\ [][Next]_vars

TypeOK == /\ tokens \in 0..MaxTokens
          /\ costKind \in CostKinds
          /\ panelUp \in BOOLEAN

PanelStaysUp == panelUp

\* Fixed code: the parse is guarded, any text keeps the panel up.
ToolParseSafe(kind, n) == TRUE
CostParseSafe(k) == TRUE
WarningParseSafe(k) == TRUE

\* Injected defect: the parse throws on malformed text. A truncated stream
\* (n < MaxTokens) or an empty text takes the panel state down.
NoToolGuard(kind, n) == n >= MaxTokens
NoCostGuard(k) == k /= "none"
NoWarningGuard(k) == k /= "corrupt"

====
