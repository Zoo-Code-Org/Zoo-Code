---- MODULE KimiCredentialCapture ----
EXTENDS Naturals
\* Models when a forced token refresh reads the credential pair and when it reads the
\* generation that owns it, in src/integrations/kimi-code/oauth.ts (getAccessToken reads the
\* pair across loadCredentials' await; startRefresh owns persisted state through
\* generation === credentialsGeneration). The pair and the storage answer of a settled refresh
\* are modelled in KimiOAuthRefresh.tla; this spec is only about the capture order.
\* Failure: a device sign-in installs pair B between the two reads. The refresh then posts the
\* pair A it snapshotted while holding B's generation, so every ownership check below reads as
\* current: its invalid_grant verdict deletes B, or its accepted rotation A2 replaces B.
\* Invariant: Safe - once the sign-in installed and the refresh settled, B is what remains.
\* Expected before any run: with the generation captured with the pair, Safe holds even though
\* the interleaving is reachable; with the generation captured after the pair read it must fail,
\* and it must also fail when either the clear or the store stops checking the generation.
\* Actual findings after the run: the plain config holds, 18 states generated and 13 distinct,
\*   depth 5. CaptureAfterPair.cfg violates Safe after 14 generated and 12 distinct along ReadPair,
\*   InstallSignIn, CaptureGenerationLate, VerdictReject: the pair read, the sign-in installing
\*   during it, then the generation read that the reviewed code does inside startRefresh, which
\*   hands the older refresh B's generation and lets its rejection delete B. ClearNoGuard.cfg
\*   violates Safe after 11 generated and 11 distinct along CaptureGeneration, ReadPair,
\*   InstallSignIn, VerdictReject, and StoreNoGuard.cfg after 12 and 12 along CaptureGeneration,
\*   ReadPair, InstallSignIn, VerdictAccept - the accepted rotation A2 landing on top of B. Two
\*   scratch probes kept outside the repo show Safe is not being satisfied by an empty set: the
\*   interleaving (step = post, snap = A, installed) is reachable in the plain shape after 7
\*   generated and 7 distinct, and settled states with the install present are reachable after 11
\*   and 11, so the invariant is checked where it can fail. Beyond TypeOK and Safe the plain run
\*   found nothing new: a null result, and a null result is data.
\* What this model does not carry: the pair the endpoint issues. The fixed code can still drop a
\*   rotation. The generation is captured before the await and the pair is read across it, so a
\*   sign-in installing between the two leaves the refresh holding the current pair under the
\*   older generation; its own save then refuses the rotation it earned and the caller is answered
\*   with null although the newer pair is valid. A row in __tests__/oauth.spec.ts pins that, and so
\*   does the review's own note about the forced caller. It is not an invariant here because the
\*   plain shape would fail it, and this folder's gate requires every variant config to fail and
\*   not to pass.
\* Checker status: TLA_JAR=<jar> ./check.sh KimiCredentialCapture, run from this folder through WSL
\*   bash, exits 0: ok KimiCredentialCapture.cfg (pass, 13 distinct states found), ok
\*   KimiCredentialCapture.CaptureAfterPair.cfg (fail, 12), ok KimiCredentialCapture.ClearNoGuard.cfg
\*   (fail, 11), ok KimiCredentialCapture.StoreNoGuard.cfg (fail, 12). Each config matched its
\*   expectation, so no WRONG line was printed. ./check.sh all was not run: this commit adds one
\*   spec and does not touch the gate script.
\* Toolchain: this Windows install has no java; the runs went through WSL bash against tla2tools.jar
\*   2.19 of 08 August 2024, sha256 936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88,
\*   kept outside the repo. Reproduce with TLA_JAR=<jar> ./check.sh KimiCredentialCapture in any
\*   shell that has a JVM. No CI step runs it yet.
\* Cost: 7 actions, 3 constants, 7 variables, 4 committed configs and 2 scratch probes. Each run
\*   above finished in well under two seconds, with java start-up most of that wall clock. Agent
\*   time, as a wall-clock estimate: about twenty minutes - reading getAccessToken and startRefresh
\*   first, then the model, then the four configs. The first candidate failed TLC's completeness
\*   check because InstallSignIn left done unassigned; that is recorded, not quietly fixed.
\* Review counts for this spec: 0 covered, 1 added, 0 gap. The added row is PR 1311 thread
\*   4789519822: this spec did not exist before the review, so nothing in it could have caught the
\*   finding. Stance caveat, stated plainly: the ratchet follows the review instead of preceding
\*   it, so it counts as added and not covered.
\* Replay on the code, measured rather than asserted: vitest 4.1.12 with
\*   --config vitest.misc.config.ts on integrations/kimi-code/__tests__/oauth.spec.ts collects 57
\*   and fails 0 on the fixed code. Passing the current generation at the call site instead of the
\*   captured one - which is the reviewed shape - fails exactly the 3 rows this unit adds and no
\*   other row. Dropping the clear's re-check fails this finding's row plus 2 rows that already
\*   pinned that check; dropping the generation half of the ownership closure fails this finding's
\*   2 rows plus 4 existing rows. All three mutants were reverted byte-identically.
\*
\* Constants - each config assigns all three, so no config can pass because a constant defaulted.
CONSTANT GenerationCapturedWithSnapshot \* TRUE: the generation is read with the pair
CONSTANT ClearChecksGeneration          \* TRUE: the invalid_grant clear re-checks it inside the queued write
CONSTANT StoreChecksGeneration          \* TRUE: the save refuses a pair whose generation moved on

VARIABLE pair    \* "A": the cached pair, "B": the pair the sign-in installed, "A2": the rotation
                 \*   the endpoint issued for A, "none": nothing stored
VARIABLE gen     \* credentialsGeneration, 0 before the install and 1 after
VARIABLE snap    \* the pair this refresh read and will post: "A" or "B"
VARIABLE capGen  \* the generation this refresh recorded as its own
VARIABLE step    \* "pre": neither read done, "gen": generation read, "pair": pair read,
                 \*   "post": both read, so the POST is in flight
VARIABLE installed \* TRUE once the sign-in's install step has run
VARIABLE done      \* TRUE once the refresh settled

vars == <<pair, gen, snap, capGen, step, installed, done>>

TypeOK == /\ pair \in {"A", "A2", "B", "none"}
        /\ gen \in 0..1
        /\ snap \in {"A", "B"}
        /\ capGen \in 0..1
        /\ step \in {"pre", "gen", "pair", "post"}
        /\ installed \in BOOLEAN
        /\ done \in BOOLEAN

Init == /\ pair = "A" /\ gen = 0 /\ snap = "A" /\ capGen = 0
        /\ step = "pre" /\ installed = FALSE /\ done = FALSE

\* The generation is read first, before the await, and the pair read is what follows across it.
CaptureGeneration == GenerationCapturedWithSnapshot /\ step = "pre" /\ ~done
                    /\ capGen' = gen /\ step' = "gen"
                    /\ UNCHANGED <<pair, gen, snap, installed, done>>

\* The pair read itself. It is the read that can span an install.
ReadPair == /\ step \in (IF GenerationCapturedWithSnapshot THEN {"gen"} ELSE {"pre"})
           /\ ~done
           /\ snap' = pair
           /\ step' = (IF GenerationCapturedWithSnapshot THEN "post" ELSE "pair")
           /\ UNCHANGED <<pair, gen, capGen, installed, done>>

\* The reviewed shape: the generation is read afterwards, inside startRefresh.
CaptureGenerationLate == ~GenerationCapturedWithSnapshot /\ step = "pair" /\ ~done
                        /\ capGen' = gen /\ step' = "post"
                        /\ UNCHANGED <<pair, gen, snap, installed, done>>

\* The sign-in's store resolves and its install step runs: a new pair under a new generation.
InstallSignIn == pair = "A" /\ ~installed /\ ~done
                 /\ pair' = "B" /\ gen' = gen + 1 /\ installed' = TRUE
                 /\ UNCHANGED <<snap, capGen, step, done>>

\* The endpoint rejects the pair this refresh posted. The clear that verdict triggers runs on the
\* credential chain and re-checks the generation inside it; only a config may drop that check.
\* A superseded pair is the only pair this endpoint answers with invalid_grant here: the model
\* does not spend states on the current pair dying of old age, which KimiOAuthRefresh covers.
VerdictReject == /\ step = "post" /\ snap # pair /\ ~done
                 /\ done' = TRUE
                 /\ pair' = IF (IF ClearChecksGeneration THEN capGen = gen ELSE TRUE)
                              THEN "none" ELSE pair
                 /\ UNCHANGED <<gen, snap, capGen, step, installed>>

\* The endpoint accepts it and rotates it. The save owns its write only while the generation it
\* captured is still current. A rotation of B is not modelled: accepting the current pair leaves
\* the pair it came from, which is all this spec needs to talk about.
VerdictAccept == /\ step = "post" /\ ~done
                 /\ done' = TRUE
                 /\ pair' = IF (IF StoreChecksGeneration THEN capGen = gen ELSE TRUE) /\ snap = "A"
                              THEN "A2" ELSE pair
                 /\ UNCHANGED <<gen, snap, capGen, step, installed>>

Done == done /\ UNCHANGED vars

Next == CaptureGeneration \/ ReadPair \/ CaptureGenerationLate \/ InstallSignIn
        \/ VerdictReject \/ VerdictAccept \/ Done

Spec == Init /\ [][Next]_vars

\* Once the sign-in installed and the refresh settled, its pair is what the manager holds.
Safe == done /\ installed => pair = "B"

====
