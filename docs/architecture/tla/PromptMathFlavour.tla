---- MODULE PromptMathFlavour ----
\* Models markdownFormattingSection (src/core/prompts/sections/markdown-formatting.ts)
\* and the chat panel math sink (webview-ui/src/components/common/MarkdownBlock.tsx).
\* Source: the MARKDOWN RULES section built into the system prompt (system.ts).
\* Sink: the panel pairs bare single dollars into math (remark-math default), like backticks.
\* Failure: the system prompt omits the markdown flavour, so the model emits math the panel
\* cannot render and output arrives garbled.
\* Invariant: ProseNeverGarbled. The model is an oracle. It follows a rule the prompt names.
\* Expect: Fixed holds in 3 states. None and NoEscapeRule fail ProseNeverGarbled.
\* Expect: MathStillRenders holds in every variant. It is the control. It says the fix must
\* not suppress real math.
\* Result: Fixed holds in 3 states. None and NoEscapeRule fail ProseNeverGarbled in
\* 4 states, on the trace: init, bare_prose emitted, garbled rendered. MathStillRenders
\* holds in all three variants.
\* Replay: scratch probe zoo2200-math-flavour-probe.mjs runs the real renderer stack on the
\* issue rows. Price prose becomes KaTeX. Escaped dollars stay text. The unfixed prompt
\* section names no flavour.
\* Not modeled: tool prompts, the condense prompt, streaming, McpExecution.tsx (same sink).
\* Cost: TLC under 5 seconds per cfg, 4 states max.
\* Review: 0 covered, 0 added, 0 gap.
\* Property test: system-prompt.spec.ts mode sweep. Unit: markdown-formatting.spec.ts.

CONSTANT Variant   \* "Fixed", "None", or "NoEscapeRule"

VARIABLES emitted, rendered

\* The model is an oracle bound by the rule the prompt names. With the escape rule named,
\* prose dollars arrive escaped. Without it they stay unconstrained.
Admissible(v) == IF v = "Fixed" THEN {"escaped_prose", "math"}
                    ELSE {"bare_prose", "escaped_prose", "math"}

\* "bare_prose" = unescaped dollar pair in prose. "escaped_prose" = \$ or a code span.
\* Sink oracle: any bare pair becomes math. Escaped text stays text. Real math renders.
Render(out) == CASE out = "bare_prose" -> "garbled"
                 [] out = "escaped_prose" -> "plain"
                 [] out = "math" -> "math"

TypeOK == /\ emitted \in {"none", "bare_prose", "escaped_prose", "math"}
          /\ rendered \in {"none", "garbled", "plain", "math"}

Init == emitted = "none" /\ rendered = "none"

Next == \E out \in Admissible(Variant) :
            /\ emitted' = out
            /\ rendered' = Render(out)

Spec == Init /\ [][Next]_<<emitted, rendered>>

\* The failure sentence, negated: prose dollars never reach the panel as math.
ProseNeverGarbled == ~(emitted = "bare_prose" /\ rendered = "garbled")

\* Control: a flavour declaration must not suppress intended math.
MathStillRenders == emitted = "math" => rendered = "math"

====
