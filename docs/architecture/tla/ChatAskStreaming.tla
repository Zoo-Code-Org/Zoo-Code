---- MODULE ChatAskStreaming ----
\* Models the webview chat panel's last-ask processing (ChatView.tsx) while the
\* host streams a tool ask, plus the streaming derivation that reads the last
\* api_req_started cost. Source: a state push that delivers a partial ask with
\* truncated JSON text (StreamToken) or an api_req_started push (PushApiReq).
\* Sink: the parse of the pushed text that feeds the approval buttons and the
\* streaming flag. Malformed text = a truncated JSON prefix or an empty text.
\* Failure: an error in the post-send state path crashes the chat panel to a
\* blank screen, losing the visible conversation.
\* Invariant PanelStaysUp: no reachable push takes the panel state down.
\* Guarded code parses with a fallback (safeJsonParse default), so malformed
\* text yields the default buttons and the panel stays up. The unguarded parse
\* throws on truncated or empty text and takes the panel down.
\* Sabotage cfgs: .NoToolGuard fails PanelStaysUp via StreamToken (a truncated
\* tool ask); .NoCostGuard fails PanelStaysUp via PushApiReq (an empty text).
\* Cost: the base run reaches 12 distinct states, the sabotage runs 2 and 4;
\* each run takes under 5 seconds.
\* Findings: on the unfixed tree the sabotage runs reproduce the crash the
\* issue reports; the base run holds once the parse guards exist.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).

EXTENDS Naturals

CONSTANTS MaxTokens, ParseGuard(_, _), CostGuard(_)

VARIABLES tokens, costKind, panelUp
vars == <<tokens, costKind, panelUp>>

CostKinds == {"none", "nocost", "withcost"}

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
PushApiReq(k) == /\ costKind' = k
                 /\ panelUp' = CostGuard(k)
                 /\ UNCHANGED <<tokens>>

Next == StreamToken \/ FinishAsk \/ (\E k \in CostKinds : PushApiReq(k))

Spec == Init /\ [][Next]_vars

TypeOK == /\ tokens \in 0..MaxTokens
          /\ costKind \in CostKinds
          /\ panelUp \in BOOLEAN

PanelStaysUp == panelUp

\* Fixed code: the parse is guarded, any text keeps the panel up.
ToolParseSafe(kind, n) == TRUE
CostParseSafe(k) == TRUE

\* Injected defect: the parse throws on malformed text. A truncated stream
\* (n < MaxTokens) or an empty text takes the panel state down.
NoToolGuard(kind, n) == n >= MaxTokens
NoCostGuard(k) == k /= "none"

====
