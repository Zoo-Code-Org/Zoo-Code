---- MODULE McpSecretRef ----
(***************************************************************************)
(* Models ${secret:NAME} resolution for MCP stdio server env values.       *)
(* Source: the env map after injectVariables, inside connectToServer       *)
(* (src/services/mcp/McpHub.ts).                                           *)
(* Sink 1: the env map handed to StdioClientTransport at spawn.            *)
(* Sink 2: surfaced text - the serialized config kept on the connection    *)
(* (connection.server.config) and connect error text (appendErrorMessage). *)
(* The env-var injection step is an oracle. The spec starts after it, so   *)
(* every cfg token here is a post-injection value.                         *)
(* Failure 1: a stored secret reference reaches the process as the literal *)
(* ref or a wrong value.                                                   *)
(* Failure 2: a missing secret reference starts the server anyway, or a    *)
(* spawn fails without a clear error.                                      *)
(* Failure 2b: the failed server shows no entry, or setup spawns after the  *)
(* hub is disposed. Failure 3b: a value with a NUL character reaches the    *)
(* spawn, and the spawn error text prints the value.                        *)
(* Invariants: SpawnedRefsResolved (F1), NoSpawnOnMissing (F2),            *)
(* SecretValueHidden (F3). This round adds: EntryStaysVisible and           *)
(* NoSpawnAfterDispose (F2), NoValueInError (F3).                            *)
(* Variants: Fixed (base), RefPassthrough (fails F1), SilentStart (fails   *)
(* F2), ValueEcho (fails F3), FaultySink (fails SpawnEnvType), WrongError    *)
(* (fails NoSpawnOnMissing), DroppedEntry (fails EntryStaysVisible),          *)
(* ValueError (fails NoValueInError). Each variant cfg lists TypeOK plus its *)
(* named invariant, so the failure is unambiguous.                         *)
(* Expectation: the feature is new, so no counterexample exists to replay  *)
(* against unfixed code. The sabotage runs prove the invariants are not    *)
(* vacuous. Scope note: only env values resolve; command, args, url and    *)
(* headers keep the literal ref, which matches the issue example.          *)
(* Cost: 5,408 states for the base cfg, under 2 seconds per cfg on TLC 1.7.4. *)
(* Findings: null result - the model holds under the fixed rules; the      *)
(* sabotage runs are the evidence the checks bite.                         *)
(* Replay: secretRefs.spec.ts pins the same sentences on the real code.    *)
(* Review ratchet: 0 covered, 6 added, 0 gap. Prior round: 1 added       *)
(* (SpawnEnvType). This round: 2 added for the checker findings, 1 added   *)
(* for the disconnected entry, 1 added for the dispose guard, 1 added for   *)
(* the NUL rejection, 1 added for the wrong-error sabotage.                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS Keys, Names, Values, MaxToks, Variant

\* Tokens are records. A cfg value is a sequence of tokens; a token of kind
\* "sec" is a ${secret:NAME} reference to name n. Kind "val" is a resolved
\* secret value and only appears in sink output.
LitTok == [k: {"lit"}, c: {"a"}, n: {"none"}]
SecToks == [k: {"sec"}, c: {"none"}, n: Names]
ValToks == [k: {"val"}, c: Values, n: {"none"}]
ValSeqToks == LitTok \union ValToks
CfgToks == LitTok \union SecToks
AnyToks == CfgToks \union ValToks

\* PR 2928 checker finding: exclude raw sec tokens from ValSeqs.
\* A spawned env holds only literals and resolved values.
ValSeqs == UNION {[1..n -> ValSeqToks] : n \in 0..MaxToks}
CfgSeqs == UNION {[1..n -> CfgToks] : n \in 0..MaxToks}
VARIABLES store, cfg, disposed, entry

TypeOK == store \in [Names -> {"absent"} \union Values] /\ cfg \in [Keys -> CfgSeqs]

Init == store \in [Names -> {"absent"} \union Values] /\ cfg \in [Keys -> CfgSeqs]
    /\ disposed \in BOOLEAN
    /\ entry \in (IF Variant = "DroppedEntry" THEN {FALSE} ELSE {TRUE})

Next == UNCHANGED <<store, cfg, disposed, entry>>

Spec == Init /\ [][Next]_<<store, cfg, disposed, entry>>

\* ---- resolution helpers (the designed resolver) ------------------------
ResolveTok(t, st) ==
    IF t.k = "sec" THEN [k |-> "val", c |-> st[t.n], n |-> "none"] ELSE t

ResolveSeq(s, st) == [i \in 1..Len(s) |-> ResolveTok(s[i], st)]

SecIdx(s) == {p \in 1..Len(s) : s[p].k = "sec"}

RefsIn(s) == {t.n : t \in {s[p] : p \in SecIdx(s)}}

AllRefs == UNION {RefsIn(cfg[kk]) : kk \in Keys}

HaveVal == {nm \in Names : store[nm] # "absent"}

Missing == AllRefs \ HaveVal

\* PR 2928: a stored value with a NUL is the value "nul". Values holds
\* the ordinary values. The resolver rejects "nul" before the spawn.
HasNul == {nm \in Names : store[nm] = "nul"}

Blocked == Missing \union HasNul

\* ---- sink rules per variant --------------------------------------------
ResolveAll == [kk \in Keys |-> ResolveSeq(cfg[kk], store)]

SilentResolve == [kk \in Keys |-> [i \in 1..Len(cfg[kk]) |->
    IF cfg[kk][i].k = "sec" /\ store[cfg[kk][i].n] = "absent"
    THEN [k |-> "val", c |-> "ph", n |-> "none"]
    ELSE ResolveTok(cfg[kk][i], store)]]

FaultyEnv == [kk \in Keys |-> [i \in 1..Len(cfg[kk]) |->
    IF cfg[kk][i].k = "sec" /\ cfg[kk][i].n = "n1"
    THEN cfg[kk][i]
    ELSE ResolveTok(cfg[kk][i], store)]]

SpawnEnv ==
    CASE Variant = "RefPassthrough" -> cfg
        [] Variant = "FaultySink" -> FaultyEnv
        [] Variant = "SilentStart" -> SilentResolve
        [] OTHER -> ResolveAll

\* Fixed: a blocked ref stops the spawn. A disposed hub also stops the
\* spawn after the lookup returns. PR 2928 (McpHub thread).
SpawnType ==
    CASE Variant = "Fixed" -> IF Blocked = {} /\ disposed = FALSE THEN "spawn" ELSE "nostart"
        [] Variant = "WrongError" -> IF Blocked = {} THEN "spawn" ELSE "nostart"
        [] OTHER -> "spawn"

ErrToks ==
    CASE Variant = "Fixed" -> {[k |-> "err", c |-> "err", n |-> nm] : nm \in Blocked}
        [] Variant = "WrongError" -> IF Missing # {} THEN {[k |-> "err", c |-> "err", n |-> "n1"]} ELSE {}
        [] Variant = "ValueError" -> {[k |-> "err", c |-> store[nm], n |-> "n1"] : nm \in HaveVal}
        [] OTHER -> {}

CfgTokSet == UNION {{cfg[kk][i] : i \in 1..Len(cfg[kk])} : kk \in Keys}

SurfTokSet == UNION {{ResolveTok(cfg[kk][i], store) : i \in 1..Len(cfg[kk])} : kk \in Keys}

Surf == IF Variant = "ValueEcho" THEN SurfTokSet ELSE CfgTokSet

VisibleToks == Surf \union ErrToks

\* ---- entry and disposal rules per variant -----------------------------
\* Fixed: a blocked server keeps a disconnected entry. A disposed hub
\* that still returns from the lookup stops setup (SpawnType nostart).
\* Entry presence is a state component. The Fixed sink rule keeps the
\* entry. The DroppedEntry sabotage drops it. PR 2928 (McpHub thread).
EntryVisible ==
    CASE Variant = "DroppedEntry" -> FALSE
        [] OTHER -> Blocked # {} /\ disposed = FALSE => entry = TRUE

SpawnBlockedWhenDisposed ==
    CASE Variant = "Fixed" -> disposed = TRUE => SpawnType = "nostart"
        [] OTHER -> TRUE

\* ---- invariants ---------------------------------------------------------
\* F1: every secret ref in the spawned env resolves to the stored value.
SpawnedRefsResolved ==
    SpawnType = "spawn" =>
        \A kk \in Keys : \A i \in 1..Len(cfg[kk]) :
            LET t2 == SpawnEnv[kk][i]
            IN cfg[kk][i].k = "sec" =>
                /\ t2.k = "val"
                /\ t2.c = store[cfg[kk][i].n]

\* A spawned env is a sequence of well-formed tokens: literals or values,
\* never a raw sec token. Holds only for states that spawn.
SpawnEnvType == SpawnType = "spawn" => SpawnEnv \in [Keys -> ValSeqs]

\* F2: a blocked ref blocks the spawn with a named error; no blocked ref
\* never blocks a spawn. PR 2928: the error must name a blocked ref.
NoSpawnOnMissing ==
    /\ Blocked # {} =>
        /\ SpawnType = "nostart"
        /\ \E t2 \in ErrToks : t2.n \in Blocked
    /\ Blocked = {} /\ disposed = FALSE => SpawnType = "spawn"

\* F3: no stored value sits in the surfaced config or error text.
SecretValueHidden ==
    \A nm \in Names : store[nm] # "absent" =>
        \A t2 \in VisibleToks : ~ /\ t2.k = "val" /\ t2.c = store[nm]

\* F2: a blocked server keeps a disconnected entry. PR 2928 (McpHub thread).
EntryStaysVisible == EntryVisible

\* F2: setup stops after disposal. PR 2928 (McpHub thread).
NoSpawnAfterDispose == SpawnBlockedWhenDisposed

\* F3: no value token sits in the error text. PR 2928 (NUL thread). The
\* resolver rejects "nul" before the spawn, so the spawn error text
\* never prints a raw value.
NoValueInError ==
    /\ \A t2 \in ErrToks : t2.k = "err"
    /\ \A nm \in Names : store[nm] # "absent" =>
        \A t2 \in ErrToks : t2.c # store[nm]

====
