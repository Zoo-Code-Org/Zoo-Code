---- MODULE LockKeyIdentity ----
\* Purpose: the advisory file lock key identity (fileLock.ts).
\* Source: resolveLockKey, branch-only fws/u2-lock-key @ 1856b30914, NOT on main; parent key fileLock.ts path.resolve (main).

\* Sink: proper-lockfile acquisition keyed by that value; two writers both holding one referent's lock; the supplied artefact spelling.

\* F1: two spellings of one file produce two lock keys, so two writers hold a lock at once; coarsening must not merge unrelated files.
\* F2: an 8.3 alias and its long form, or a symlink and its referent, compute two keys; fs.realpath returns the spelling handed to it.

\* F3a: a caller-supplied artefact spelling does not reach the library verbatim.
\* F3b: two derived spellings of one file differ, so one file carries two lock artefacts.

\* Invariants: OneReferentOneKey, NoCoarsening, ArtefactSpellingReachesVerbatim, DerivedSpellingsRepeat.

\* EXPECTED: base cfg passes clean; SpellingSplit, AliasNoResolve and NativeAliasUnresolved violate OneReferentOneKey;
\*   CoarseKey violates NoCoarsening; SuppliedSpellingDropped violates ArtefactSpellingReachesVerbatim; DerivedSpellingUnstable violates DerivedSpellingsRepeat.

\* Configs: LockKeyIdentity.cfg (Mode=Canonical, must pass) plus .SpellingSplit, .AliasNoResolve,
\*   .NativeAliasUnresolved, .CoarseKey, .SuppliedSpellingDropped, .DerivedSpellingUnstable.

\* Ratchet: 0 covered, 0 added, 0 gap; no review round has run on these spec files yet.
\* Adjacency: JsonFileLockIdentity.tla (main) is the lock-identity sibling; WriteChainTargetCheck.tla (branch #1918) holds the recheck half.

\* Result: base cfg passed clean (414 states); every variant violated exactly its assigned invariant.
\* Cost: 7 TLC runs (1 base + 6 variants), each under a minute, one worker.
EXTENDS Integers, FiniteSets

Mode == "Canonical"

Spellings == {"alias", "long", "short", "unrelated"}
Writers   == {"w1", "w2"}
KeyDomain == Spellings \cup {"none"}

VARIABLES lockKey, used, supplied, artifact, derivedSeen
vars == <<lockKey, used, supplied, artifact, derivedSeen>>

\* The file each spelling resolves to. alias, long and short name one referent R; unrelated is U.
ReferentOf(s) == IF s = "unrelated" THEN "U" ELSE "R"

\* The lock key a spelling produces, per mode. Canonical resolves through identity so alias, long
\* and short share one key. The sabotage modes split the key or coarsen it.
KeyOf(s) ==
  CASE Mode = "Canonical" -> IF s = "unrelated" THEN "K_U" ELSE "K_R"
    [] Mode = "SpellingSplit" -> s
    [] Mode = "AliasNoResolve" ->
         IF s = "alias" THEN "K_alias" ELSE IF s = "unrelated" THEN "K_U" ELSE "K_R"
    [] Mode = "NativeAliasUnresolved" ->
         IF s = "short" THEN "K_short" ELSE IF s = "unrelated" THEN "K_U" ELSE "K_R"
    [] Mode = "CoarseKey" -> "K_all"
    [] Mode = "SuppliedSpellingDropped" -> IF s = "unrelated" THEN "K_U" ELSE "K_R"
    [] Mode = "DerivedSpellingUnstable" -> IF s = "unrelated" THEN "K_U" ELSE "K_R"

Init ==
  /\ lockKey = [w \in Writers |-> "none"]
  /\ used = {} /\ supplied = FALSE /\ artifact = "none" /\ derivedSeen = {}

\* Acquire a lock through a spelling, only if no other writer already holds that key's referent.
Acquire ==
  \E w \in Writers :
    \E s \in Spellings :
      /\ lockKey[w] = "none"
      /\ \A v \in Writers : v # w => lockKey[v] = "none" \/ KeyOf(lockKey[v]) # KeyOf(s)
      /\ lockKey' = [lockKey EXCEPT ![w] = s]
      /\ used' = used \cup {s}
      /\ UNCHANGED <<supplied, artifact, derivedSeen>>

Release ==
  \E w \in Writers :
  /\ lockKey[w] # "none"
  /\ lockKey' = [lockKey EXCEPT ![w] = "none"]
  /\ UNCHANGED <<used, supplied, artifact, derivedSeen>>

\* Acquire with a caller-supplied artefact spelling. The fixed mode delivers it verbatim; the
\* SuppliedSpellingDropped reading drops it and uses a derived spelling instead.
AcquireSupplied ==
  \E w \in Writers :
    \E s \in Spellings :
      /\ lockKey[w] = "none" /\ artifact = "none"
      /\ \A v \in Writers : v # w => lockKey[v] = "none" \/ KeyOf(lockKey[v]) # KeyOf(s)
      /\ lockKey' = [lockKey EXCEPT ![w] = s]
      /\ used' = used \cup {s}
      /\ supplied' = TRUE
      /\ artifact' = IF Mode = "SuppliedSpellingDropped" THEN "d1" ELSE "verbatim"
      /\ UNCHANGED derivedSeen

\* Derive the artefact spelling from a file. Fixed repeats one spelling; DerivedSpellingUnstable
\* can produce a second one for the same file. Each call records the spelling it produced.
Derive ==
  \E d \in (IF Mode = "DerivedSpellingUnstable" THEN {"d1", "d2"} ELSE {"d1"}) :
  /\ derivedSeen' = derivedSeen \cup {d}
  /\ UNCHANGED <<lockKey, used, supplied, artifact>>

Next == Acquire \/ Release \/ AcquireSupplied \/ Derive

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ lockKey \in [Writers -> KeyDomain]
  /\ used \subseteq Spellings
  /\ supplied \in BOOLEAN
  /\ artifact \in {"none", "verbatim", "d1"}
  /\ derivedSeen \subseteq {"d1", "d2"}

\* F1+F2+F4: one referent, one key, and at most one holder per referent.
OneReferentOneKey ==
  /\ \A s1, s2 \in Spellings : ReferentOf(s1) = ReferentOf(s2) => KeyOf(s1) = KeyOf(s2)
  /\ \A w1, w2 \in Writers :
       w1 # w2 => lockKey[w1] = "none" \/ lockKey[w2] = "none"
                  \/ ReferentOf(lockKey[w1]) # ReferentOf(lockKey[w2])

\* F1: unrelated files keep independent keys (no coarsening), over the spellings actually used.
NoCoarsening ==
  \A s1, s2 \in used :
    ReferentOf(s1) # ReferentOf(s2) => KeyOf(s1) # KeyOf(s2)

\* F3a: a supplied artefact spelling reaches the library verbatim.
ArtefactSpellingReachesVerbatim == supplied => artifact = "verbatim"

\* F3b: derived spellings of one file repeat exactly.
DerivedSpellingsRepeat == Cardinality(derivedSeen) <= 1

====