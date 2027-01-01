---- MODULE MarkdownDepthMC ----
\* Finite chain depths and the fixed plus sabotage operators for MarkdownDepth.
EXTENDS MarkdownDepth

MCMaxInput == 12
MCCap == 5
MCBudget == 9

\* The shipped transform: identity within the cap, the wrapper-bound cap+4
\* beyond it. A boundary list keeps listItem -> paragraph -> text and a
\* boundary table keeps tableRow -> tableCell -> text; a hoisted footnote
\* definition absorbed into a boundary list item adds one more wrapper
\* (listItem -> footnoteDefinition -> paragraph -> text), so the deepest
\* sink chain reaches Cap + 4 levels below the boundary node.
FixedCapDepth(d) == IF d <= Cap THEN d ELSE Cap + 4
FixedTailKept(d) == d > Cap

\* Sabotage: no cap at all. This is the unfixed code (issue #2156).
IdentityDepth(d) == d

\* Sabotage: the cap drops the deep tail instead of flattening it.
DropTailKept(d) == FALSE

\* Sabotage: the cap boundary sits two levels low, so a legitimate chain
\* of depth Cap is rewritten to Cap - 1.
OvercapDepth(d) == IF d <= Cap - 2 THEN d ELSE Cap - 1

====
