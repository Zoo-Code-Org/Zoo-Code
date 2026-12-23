-------------------------- MODULE MarkdownHeadersMC --------------------------
EXTENDS MarkdownHeaders

CONSTANT Variant

\* Replay the input classes at parseMarkdown. The oracle supplies the header result.
\* PR #3128 findings 2-5 add exclusions, underline anchors, and leading Unicode whitespace.
Cases ==
    { [kind |-> "atx", size |-> 8, expected |-> "h1"],
      [kind |-> "atx-carriage-return", size |-> 16, expected |-> "none"],
      [kind |-> "setext-equals-excluded", size |-> 7, expected |-> "none"],
      [kind |-> "setext-dash-excluded", size |-> 7, expected |-> "none"],
      [kind |-> "setext-underline-prefix", size |-> 11, expected |-> "none"],
      [kind |-> "setext-underline-suffix", size |-> 11, expected |-> "none"],
      [kind |-> "setext-unicode-indent", size |-> 12, expected |-> "h2"],
      [kind |-> "setext-final-exclusion", size |-> 6, expected |-> "h2"] }

HeaderOracle ==
    [c \in Cases |->
        IF Variant = "accept-excluded" /\ c.kind = "setext-equals-excluded"
        THEN "h1"
        ELSE c.expected]

\* Count abstract character visits. The old matcher retries the text at each split.
WorkOracle ==
    [c \in Cases |->
        IF Variant = "old-atx" /\ c.kind = "atx-carriage-return"
        THEN ((c.size - 3) * (c.size - 2)) \div 2
        ELSE 3 * c.size]
=============================================================================
