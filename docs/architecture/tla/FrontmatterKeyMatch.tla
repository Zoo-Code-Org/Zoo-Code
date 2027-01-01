---- MODULE FrontmatterKeyMatch ----
\* Loop 3 of PR #1321 (review threads PRRT_kwDOSK-bwM7ACALw, CWE-1333;
\* PRRT_kwDOSK-bwM7AEahc, input domain; PRRT_kwDOSK-bwM7AEahj, invariant name).
\* The key argument of getFrontmatterLine (src/services/skills/SkillsManager.ts)
\* is interpolated into the RegExp that picks the frontmatter line the
\* diagnostic quotes. Source: the key argument. Sink: the per-line pattern test.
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
\* contract: literal key, optional whitespace, colon) and DecoyPairInDomain (the
\* domain holds a pair that the contract rejects, so a failure is not vacuous).
\* Mode selects the matcher: "Escaped" = the fixed construction, "Unescaped" =
\* the pre-fix construction (the sabotage run). Spelled "Unescaped", not "Raw":
\* TLC 2.19 rejects the cfg string value "Raw" with a misleading "did not
\* specify the initial state predicate" error (probed: RAW/raw/RawX fine, "Raw"
\* not).
\*
\* Input rule (procedure step 6): the oracle may agree only with a pair that the
\* real unescaped pattern accepts. UnescapedAccepts holds those pairs, replayed on
\* the real patterns before the run. Without this rule TLC reports
\* ("(a)+", "des: z"), which the real pattern rejects: an oracle-only false
\* alarm, not evidence of the pre-fix behavior.
\*
\* Expect BEFORE the run: NoBroadening holds for Mode="Escaped"; the
\* UnescapedMode variant fails NoBroadening on the replayed pair;
\* DecoyPairInDomain holds in both configs. The backtracking half is not TLC-able
\* (no time model); the escape rule removes both halves at construction.
\*
\* Replay BEFORE the run (node, real patterns, keys {description, de*s, (a)+},
\* lines of both configs): key "de*s" with line "des: z" broadens (raw true,
\* escaped false). Key "de*s" with line "description: x" does not (both false).
\* The variant counterexample ("(a)+", "des: z") is not replayable either
\* (both false), so the input rule above removes it (thread PRRT_kwDOSK-bwM7AEahc).
\*
\* Result AFTER: base config passes in 2 distinct states, because the input rule
\* leaves the empty oracle and the one replayed pair. The UnescapedMode variant
\* fails NoBroadening on ("de*s", "des: z"), the pair the replay confirms.
\* DecoyPairInDomain holds by domain in both configs; it checks the domain, not
\* the matcher, so it is named for what it checks (thread PRRT_kwDOSK-bwM7AEahj).
\* A matcher witness stays a replay, because an existential witness cannot be an
\* invariant of the config that must pass.
\*
\* Review ratchet: covered = NoBroadening (PR #1321 thread PRRT_kwDOSK-bwM7ACALw);
\* added = DecoyPairInDomain and the input rule (threads PRRT_kwDOSK-bwM7AEahc
\* and PRRT_kwDOSK-bwM7AEahj); gap = 1, matcher broadening has no TLC invariant.
\* The backtracking half is a named gap (no time model), covered by the escape rule
\* itself and the mutation gate on the same lines.
\*
\* Property test: SkillsManager.spec.ts row "whitespace before the colon" keeps
\* the quote hint - the literal-prefix contract on the real code path.
\* Not modeled: the YAML parser, the file reader, i18n rendering.
\* Cost: TLC runs in under 1 second per config. Agent time is not measured.
EXTENDS Sequences, Integers

CONSTANTS KeyDomain, LineDomain, Mode, UnescapedAccepts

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

\* A pair as one string, so the config file can hold the replayed set.
PairKey(k, l) == k \o "|" \o l

\* The input rule keeps the oracle on pairs the real pattern accepts.
Init ==
  /\ raw \in [KeyDomain \X LineDomain -> BOOLEAN]
  /\ \A k \in KeyDomain, l \in LineDomain :
       raw[k, l] => PairKey(k, l) \in UnescapedAccepts
Next == UNCHANGED raw
vars == <<raw>>
Spec == Init /\ [][Next]_vars

\* Safety: the matcher in use never agrees beyond the literal-prefix contract.
NoBroadening ==
  \A k \in KeyDomain, l \in LineDomain : MatchUsed(k, l) => LiteralPrefix(k, l)

\* Ratchet: the input domain holds a pair the contract rejects, so the unescaped
\* matcher has a pair to agree with. This is domain coverage, not matcher
\* behavior: every raw assignment FALSE still satisfies it. Holds in both modes.
DecoyPairInDomain ==
  \E k \in KeyDomain, l \in LineDomain : ~LiteralPrefix(k, l)
====
