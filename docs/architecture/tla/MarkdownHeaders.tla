--------------------------- MODULE MarkdownHeaders ---------------------------
EXTENDS Naturals

\* Source: parseMarkdown receives Markdown after the callers read or build it.
\* Sinks: parseSourceCodeDefinitionsForFile and parseMarkdownContent read the returned captures.
\* Failures: A line receives a different header result. Recognition work exceeds a linear bound.
\* Expectation: The old ATX recognizer exceeds the bound. The fixed version keeps the same results.
\* The review was supplied before this spec. The invariants were written before the code change.
\* PR #3128 summary: covered 1 (1), added 4 (2-5), gap 5 (6-10).
\* The gaps concern comments, corpus size, implementation style, and test layout.
\* Cost: TLC checked eight input classes. The three configs ran in about two seconds.
\* Findings: The base passed. OldAtx failed LinearRecognition. AcceptExcluded failed PreservesHeaders.
\* Replay: The original parser took 14.46 seconds on the CRLF property test. The fixed parser passed.
\* The model uses work estimates and expected captures. Vitest checks the actual parser.
\* The model found no new failures.

CONSTANTS Inputs, Result, Work
VARIABLE input

Init == input \in Inputs
Next == UNCHANGED input

PreservesHeaders == Result[input] = input.expected
LinearRecognition == Work[input] <= 3 * input.size
=============================================================================
