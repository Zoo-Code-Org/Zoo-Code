---- MODULE McpRankCursorMC ----
\* Source: cursor inputs. Sink: McpRankCursor. Failure: valid and invalid cursor paths get no coverage.
\* Expect: Fixed holds; both faults fail. Cost and findings are in the behavior module header.
EXTENDS McpRankCursor
MCCursors == {-1, 0, 1}
====
