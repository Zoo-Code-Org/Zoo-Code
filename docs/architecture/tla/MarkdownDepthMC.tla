---- MODULE MarkdownDepthMC ----
\* Finite chain depths and the fixed plus sabotage operators for MarkdownDepth.
EXTENDS MarkdownDepth

MCMaxInput == 8
MCCap == 5
MCBudget == 6

\* The shipped transform: identity within the cap, cap+1 with a kept tail.
FixedCapDepth(d) == IF d <= Cap THEN d ELSE Cap + 1
FixedTailKept(d) == d > Cap

\* Sabotage: no cap at all. This is the unfixed code (issue #2156).
IdentityDepth(d) == d

\* Sabotage: the cap drops the deep tail instead of flattening it.
DropTailKept(d) == FALSE

\* Sabotage: the cap boundary sits two levels low, so a legitimate chain
\* of depth Cap is rewritten to Cap - 1.
OvercapDepth(d) == IF d <= Cap - 2 THEN d ELSE Cap - 1

====
