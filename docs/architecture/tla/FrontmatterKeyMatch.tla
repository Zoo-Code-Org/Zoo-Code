---- MODULE FrontmatterKeyMatch ----
\* Loop-2 of PR #1321 (review thread PRRT_kwDOSK-bwM7ACALw, CWE-1333). The key
\* argument of getFrontmatterLine (src/services/skills/SkillsManager.ts) is
\* interpolated into the RegExp that picks the frontmatter line the diagnostic
\* quotes. Source: the key argument. Sink: the per-line pattern test.
\*
\* Failure the change must prevent (one sentence): a key carrying regex
\* metacharacters, interpolated unescaped, matches frontmatter lines the caller
\* did not name - and with a nested-quantifier key can backtrack catastrophically.
\*
\* Step 1 search: Frontmatter.tla models the sibling sink (the parseFrontmatter
\* engine guard in src/utils/safeFrontmatter.ts); its source and sink differ
\* (header language vs line selection), so this is a new module, not an extension.
\* UrlRedaction.tla is the same shape (regex construction, Variant constant) and
\* supplies the oracle idiom: an unconstrained variable, not a set-union operator.
\*
\* Invariants: NoBroadening (the matcher in use agrees with the literal-prefix
\* contract: literal key, optional whitespace, colon) and RawKeyBroadensMatch
\* (the unescaped interpolation admits a decoy line). Mode selects the matcher:
\* "Escaped" = the fixed construction, "Unescaped" = the pre-fix construction
\* (the sabotage run). Spelled "Unescaped", not "Raw": TLC 2.19 rejects the cfg
\* string value "Raw" with a misleading "did not specify the initial state
\* predicate" error (probed: RAW/raw/RawX fine, "Raw" not).
\*
\* Expect BEFORE the run: NoBroadening holds for Mode="Escaped" (the matcher is
\* the literal-prefix contract by construction); the UnescapedMode variant fails
\* NoBroadening when the oracle raw agrees with a decoy line; RawKeyBroadensMatch
\* holds for "Unescaped" and is vacuous for "Escaped" (recorded, not hidden). The
\* backtracking half of the finding is not TLC-able (no time model); the escape
\* rule removes both halves at pattern construction.
\* Result AFTER: base config passes in 32,768 states (2^15 oracle assignments);
\* the UnescapedMode variant fails NoBroadening - counterexample: raw agrees TRUE
\* with a decoy pair (e.g. ("de*s", "description: x")), a line whose literal
\* prefix is not the key; RawKeyBroadensMatch holds by domain in both configs.
\*
\* Review ratchet: covered = NoBroadening (PR 1321 thread PRRT_kwDOSK-bwM7ACALw);
\* added = RawKeyBroadensMatch; gap = 0 expressible gaps; the backtracking half
\* is a named gap (not expressible without a time model), covered by the escape
\* rule itself and the mutation gate on the same lines.
\*
\* Property test: SkillsManager.spec.ts row "whitespace before the colon" keeps
\* the quote hint - the literal-prefix contract on the real code path.
\* Not modeled: the YAML parser, the file reader, i18n rendering.
\* Cost: TLC runs in under 1 second per config. Agent time is not measured.
EXTENDS Sequences, Integers

CONSTANTS KeyDomain, LineDomain, Mode

ASSUME ModeAssumption ==
  Mode \in {"Unescaped", "Escaped"}

VARIABLES raw

\* Literal key, optional whitespace, colon: the sink contract the escape fixes.
WS == {"", " ", "  "}
LiteralPrefix(k, l) ==
  \E ws \in WS :
    Len(l) >= Len(k) + Len(ws) + 1
    /\ SubSeq(l, 1, Len(k)) = k
    /\ SubSeq(l, Len(k) + 1, Len(k) + Len(ws)) = ws
    /\ SubSeq(l, Len(k) + Len(ws) + 1, Len(k) + Len(ws) + 1) = ":"

\* The oracle: the unescaped interpolation agrees per line with any result
\* (unconstrained variable, the UrlRedaction idiom). TLC tries every result.
MatchUsed(k, l) == IF Mode = "Unescaped" THEN raw[k, l] ELSE LiteralPrefix(k, l)

Init == raw \in [KeyDomain \X LineDomain -> BOOLEAN]
Next == UNCHANGED raw
vars == <<raw>>
Spec == Init /\ [][Next]_vars

\* Safety: the matcher in use never agrees beyond the literal-prefix contract.
NoBroadening ==
  \A k \in KeyDomain, l \in LineDomain : MatchUsed(k, l) => LiteralPrefix(k, l)

\* Ratchet: the broadening the review finding names is realizable in the domain:
\* some (key, line) pair is a decoy, so the unescaped pattern can agree with it.
\* Holds by domain in both modes; its teeth show in the UnescapedMode variant,
\* where NoBroadening fails on the same pair.
RawKeyBroadensMatch ==
  \E k \in KeyDomain, l \in LineDomain : ~LiteralPrefix(k, l)
====