---- MODULE SummarizerRequestBound ----
\* Models the condensation boundary of summarizeConversation
\* (src/core/condense/index.ts) for OpenAI-compatible handlers.
\* Source: the overage the API handler reports. summarizeConversation asks
\* measureInputOverageChars (src/api/index.ts) and passes the result to
\* trimToolResultTextForCondensing. Before the fix only the vscode-lm handler
\* implemented it (src/api/providers/vscode-lm.ts), so an OpenAI-compatible
\* handler reported no overage and the summarizer request carried raw
\* tool-result payloads.
\* Sink: apiHandler.createMessage (the request body). A local endpoint rejects
\* an over-budget request with HTTP 400 (issue 718), so the task cannot condense
\* and falls back to truncation every turn.
\* Failure: the context-condensing request is malformed for local
\* OpenAI-compatible endpoints and fails with 400, so long tasks cannot condense.
\* Each message stands for one flattened tool-result text and its raw char
\* count. A trimmed result keeps an excerpt (trimMiddle keeps a head and a
\* tail plus a marker, so a sent text is never empty). The excerpt size covers
\* the truncation marker, which costs about 70 chars, so a trimmed result
\* keeps a size the real reducer can reach.
\* Invariant RequestWithinBudget: a built request never exceeds the endpoint
\* input budget.
\* Invariant PairsPreserved: a built request keeps one tool-result text for
\* every message, so every tool_use stays paired with its result.
\* Variant "Unfixed" is the pre-fix code: no overage, raw payloads.
\* Variant "Fixed" bounds content: a result above the excerpt size is trimmed
\* when the request is over budget.
\* Variant "DropPair" is the wrong fix that deletes oversized results; it must
\* break PairsPreserved only, which shows both invariants are not vacuous.
\* Expected before the run: Fixed holds both invariants. Unfixed breaks
\* RequestWithinBudget and keeps PairsPreserved. DropPair breaks
\* PairsPreserved and keeps RequestWithinBudget.
\* Not modeled: token estimates (sizes are chars), the trim order (largest
\* first), the per-result minimum, images, and non-tool text. The budget is a
\* constant; the real budget is (contextWindow - reserved output) times a
\* fraction times chars per token minus system prompt minus tool schemas.
\* Cost: 16 distinct states on the pass cfg, 12 on each sabotage, under 10
\* seconds per cfg. Agent time is not measured.
\* Result: SummarizerRequestBound.cfg (Fixed) holds all three invariants with
\* 16 distinct states. Unfixed violates RequestWithinBudget with 12 states
\* (three big results send 15000 chars against a budget of 6000). DropPair
\* violates PairsPreserved with 12 states and keeps RequestWithinBudget.
\* Findings: added 3, covered 0, gap 2. The two added invariants are
\* RequestWithinBudget and PairsPreserved. PR 2879 review round 1 added the
\* reachable excerpt size (the first cfg trimmed a 60-char result to 8, below
\* the real marker cost) and left one gap: the per-subclass output reserve
\* (DeepSeek caps its output to a share of the context) is abstracted into the
\* constant Budget here, and the exact endpoint admission rule is
\* endpoint-specific, so both stay gaps.
EXTENDS Naturals, Sequences

CONSTANTS MaxMsgs, Sizes, Budget, Excerpt, Variant

VARIABLES msgs, sent
vars == <<msgs, sent>>

Histories == [1..MaxMsgs -> Sizes]

\* The marker plus head and tail of a trimmed text is never empty, so a sent
\* char count is at least the excerpt size once a trim happened.
TypeOK == msgs \in Histories /\ (sent = <<>> \/ sent \in [1..MaxMsgs -> 0..Budget])

Init == msgs \in Histories /\ sent = <<>>

SeqSum(S) ==
    LET F[i \in 0..Len(S)] == IF i = 0 THEN 0 ELSE F[i - 1] + S[i]
    IN F[Len(S)]

OverBudget == SeqSum(msgs) > Budget

\* One build per run; the built value then stutters.
Build ==
    /\ sent' = CASE Variant = "Unfixed" -> msgs
                 [] Variant = "DropPair" ->
                     [i \in 1..MaxMsgs |-> IF OverBudget /\ msgs[i] > Excerpt THEN 0 ELSE msgs[i]]
                 [] OTHER ->
                     [i \in 1..MaxMsgs |-> IF OverBudget /\ msgs[i] > Excerpt THEN Excerpt ELSE msgs[i]]
    /\ UNCHANGED msgs

Next == Build

Spec == Init /\ [][Next]_vars

\* Safety: the request the sink receives fits the endpoint input budget.
RequestWithinBudget == sent = <<>> \/ SeqSum(sent) <= Budget

\* Safety: every history message keeps a tool-result text on the wire, so a
\* tool_use never loses its paired result.
PairsPreserved == sent = <<>> \/ \A i \in 1..Len(sent) : sent[i] >= 1

====
