---- MODULE WorkspaceContainmentMC ----
\* Model-checking settings for WorkspaceContainment. Each *Gate operator is one variant.
EXTENDS WorkspaceContainment

\* Code before the fix (issue 2344): the payload's lexical flag alone.
LexicalOnly(lex, real) == lex

\* The write branch drops containment: `alwaysAllowWrite` alone approves.
NoContainment(lex, real) == FALSE

\* Over-reject: every write counts as outside.
NeverInside(lex, real) == TRUE

====
