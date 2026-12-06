---- MODULE MarkdownDepth ----
\* Source: chat message text parsed to a markdown AST in MarkdownBlock.tsx.
\* Sink: remark-rehype's recursive mdast-to-hast walk (react-markdown render).
\* Failure: a message whose containers nest deeper than the converter stack
\* budget overflows the JS stack and crashes the chat webview (issue #2156).
\* The fix caps the AST depth and flattens deeper content to plain text.
\* NoStackOverflow checks the crash. NoLegitRewrite checks an unchanged render
\* within the cap. NoSilentDrop checks the tail text survives flattening.
\* Model: one render decision per input chain depth. The parser and the DOM
\* stay oracles; only the chain depth is modeled.
\* Measured floor: node 26 crashes remark-rehype between 2500 and 3000 quote
\* levels; the reporter's Chromium crashed on nested lists. Cap+1 = 6 model
\* levels stand for MAX_MARKDOWN_NESTING_DEPTH + 2 real levels (100 + 2),
\* two orders of magnitude below the measured floor.
\* Expectation before the run: IdentityDepth fails NoStackOverflow at chain
\* depths 7..8; DropTailKept fails NoSilentDrop at depths 6..8; OvercapDepth
\* fails NoLegitRewrite at depth 5. The fixed model passes all four checks.
\* Findings: the identity trace is the issue crash itself (unbounded chain).
\* Results: base 9 states pass all four; all three sabotages fail the named
\* invariant only. Cost: about one minute total, one agent, no delegates.
\* Simplification: outDepth and tailKept are functions of inDepth, the model
\* holds one decision action, and no extra state variable remains.
\* Ratchet: 0 covered, 0 added, 0 gaps (first version, no review yet).
\* TLC checks this model, not implementation correctness.
EXTENDS Naturals
CONSTANTS MaxInput, Cap, Budget, CapDepth(_), TailKept(_)
VARIABLES inDepth, outDepth, tailKept
vars == <<inDepth, outDepth, tailKept>>

\* One decision per message: the sink chain depth and the tail-kept flag.
Init == \E d \in 0..MaxInput :
    /\ inDepth = d
    /\ outDepth = CapDepth(d)
    /\ tailKept = TailKept(d)

Next == UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ inDepth \in 0..MaxInput
    /\ outDepth \in 0..MaxInput + 1
    /\ tailKept \in BOOLEAN

\* The hast walk never receives a chain past the converter stack budget.
NoStackOverflow == outDepth <= Budget

\* A chain within the cap renders at its own depth.
NoLegitRewrite == (inDepth <= Cap) => (outDepth = inDepth)

\* A truncated chain keeps its tail text.
NoSilentDrop == (inDepth > Cap) => tailKept

====
