---- MODULE WorkspaceContainmentMC ----
\* Model-checking settings for WorkspaceContainment. Each *Gate and *Source operator is one variant.
EXTENDS WorkspaceContainment

\* Code before the fix (issue 2344): drops the realpath conjunct. The lexical flag alone decides containment.
LexicalOnly(lex, real, native) == lex \/ \lnot native

\* The write branch drops containment: a payload it can verify is approved by `alwaysAllowWrite` alone.
NoContainment(lex, real, native) == \lnot native

\* Over-reject: every write counts as outside.
NeverInside(lex, real, native) == TRUE

\* PR 2816 round 1, thread r4792649128: drops the native-target conjunct. The gate trusts a display path (F3).
CorruptDisplay(lex, real, native) == lex \/ real

\* PR 2816 round 1, thread r4792649138: the `generate_image` payload before the round, which named the bare
\* path alone. The gate cannot tell a complete target list from a partial one (F4).
IncompleteSource(native, all) == TRUE

====
