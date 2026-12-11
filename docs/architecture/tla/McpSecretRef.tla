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
(* Failure 3: a secret value reaches the surfaced config or error text.    *)
(* Invariants: SpawnedRefsResolved (F1), NoSpawnOnMissing (F2),            *)
(* SecretValueHidden (F3).                                                 *)
(* Variants: Fixed (base), RefPassthrough (fails F1), SilentStart (fails   *)
(* F2), ValueEcho (fails F3). Each variant cfg lists only TypeOK plus its  *)
(* named invariant, so the failure is unambiguous.                         *)
(* Expectation: the feature is new, so no counterexample exists to replay  *)
(* against unfixed code. The sabotage runs prove the invariants are not    *)
(* vacuous. Scope note: only env values resolve; command, args, url and    *)
(* headers keep the literal ref, which matches the issue example.          *)
(* Cost: 1,521 states, under 1 second per cfg on TLC 1.7.4.                *)
(* Findings: null result - the model holds under the fixed rules; the      *)
(* sabotage runs are the evidence the checks bite.                         *)
(* Replay: secretRefs.spec.ts pins the same sentences on the real code.    *)
(* Review ratchet: 0 covered, 1 added (SpawnEnvType, from the cr-dry-run   *)
(* dead-definition finding), 0 gap.                                        *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS Keys, Names, Values, MaxToks, Variant

\* Tokens are records. A cfg value is a sequence of tokens; a token of kind
\* "sec" is a ${secret:NAME} reference to name n. Kind "val" is a resolved
\* secret value and only appears in sink output.
LitTok == [k: {"lit"}, c: {"a"}, n: {"none"}]
SecToks == [k: {"sec"}, c: {"none"}, n: Names]
ValToks == [k: {"val"}, c: Values, n: {"none"}]
CfgToks == LitTok \union SecToks
AnyToks == CfgToks \union ValToks

ValSeqs == UNION {[1..n -> AnyToks] : n \in 0..MaxToks}
CfgSeqs == UNION {[1..n -> CfgToks] : n \in 0..MaxToks}
VARIABLES store, cfg

TypeOK == store \in [Names -> {"absent"} \union Values] /\ cfg \in [Keys -> CfgSeqs]

Init == store \in [Names -> {"absent"} \union Values] /\ cfg \in [Keys -> CfgSeqs]

Next == UNCHANGED <<store, cfg>>

Spec == Init /\ [][Next]_<<store, cfg>>

\* ---- resolution helpers (the designed resolver) ------------------------
ResolveTok(t, st) ==
    IF t.k = "sec" THEN [k |-> "val", c |-> st[t.n], n |-> "none"] ELSE t

ResolveSeq(s, st) == [i \in 1..Len(s) |-> ResolveTok(s[i], st)]

SecIdx(s) == {p \in 1..Len(s) : s[p].k = "sec"}

RefsIn(s) == {t.n : t \in {s[p] : p \in SecIdx(s)}}

AllRefs == UNION {RefsIn(cfg[kk]) : kk \in Keys}

HaveVal == {nm \in Names : store[nm] # "absent"}

Missing == AllRefs \ HaveVal

\* ---- sink rules per variant --------------------------------------------
ResolveAll == [kk \in Keys |-> ResolveSeq(cfg[kk], store)]

SilentResolve == [kk \in Keys |-> [i \in 1..Len(cfg[kk]) |->
    IF cfg[kk][i].k = "sec" /\ store[cfg[kk][i].n] = "absent"
    THEN [k |-> "val", c |-> "ph", n |-> "none"]
    ELSE ResolveTok(cfg[kk][i], store)]]

SpawnEnv ==
    CASE Variant = "RefPassthrough" -> cfg
        [] Variant = "SilentStart" -> SilentResolve
        [] OTHER -> ResolveAll

SpawnType ==
    CASE Variant = "Fixed" -> IF Missing = {} THEN "spawn" ELSE "nostart"
        [] OTHER -> "spawn"

ErrToks ==
    CASE Variant = "Fixed" -> {[k |-> "err", c |-> "err", n |-> nm] : nm \in Missing}
        [] OTHER -> {}

CfgTokSet == UNION {{cfg[kk][i] : i \in 1..Len(cfg[kk])} : kk \in Keys}

SurfTokSet == UNION {{ResolveTok(cfg[kk][i], store) : i \in 1..Len(cfg[kk])} : kk \in Keys}

Surf == IF Variant = "ValueEcho" THEN SurfTokSet ELSE CfgTokSet

VisibleToks == Surf \union ErrToks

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

\* F2: a missing ref blocks the spawn with a named error; no missing ref
\* never blocks a spawn.
NoSpawnOnMissing ==
    /\ Missing # {} => SpawnType = "nostart" /\ ErrToks # {}
    /\ Missing = {} => SpawnType = "spawn"

\* F3: no stored value sits in the surfaced config or error text.
SecretValueHidden ==
    \A nm \in Names : store[nm] # "absent" =>
        \A t2 \in VisibleToks : ~ /\ t2.k = "val" /\ t2.c = store[nm]

====
