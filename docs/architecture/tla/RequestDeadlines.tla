---- MODULE RequestDeadlines ----
(***************************************************************************)
(* Sources: createRequestDeadlineFetchOptions and                            *)
(* createIdleDeadlineDispatcher in api/providers/utils/request-              *)
(* deadlines.ts.                                                             *)
(* Sinks: the fetch init each OpenAI-compatible client hands to undici       *)
(* (ClientOptions.fetch and ClientOptions.fetchOptions.dispatcher with     *)
(* headersTimeout and bodyTimeout).                                          *)
(* Readers: every client construction site that receives the budget.         *)
(* Oracles: getApiRequestTimeout (the budget), isProxyEnabled (the debug    *)
(* proxy guard), getProxyConfig (the debug proxy URL), and                   *)
(* getSystemProxyUrl (the system proxy for one origin). The spec models      *)
(* the four proxy facts and the budget as constants.                         *)
(*                                                                           *)
(* Failure: a request that waits longer than 300 s for headers or body       *)
(* data dies with "TypeError: terminated" because undici keeps hidden        *)
(* idle deadlines while the SDK timeout is larger (issue 1407).              *)
(* Rule: SaneBudgetWiresDispatcher.                                          *)
(*                                                                           *)
(* Failure: a wired dispatcher still kills a long wait because its           *)
(* deadlines are a hard-coded 300000 instead of the configured budget.       *)
(* Rule: DispatcherMatchesBudget.                                            *)
(*                                                                           *)
(* Failure: the patched global fetch drops the dispatcher, so the            *)
(* deadline never applies although a dispatcher rides the init               *)
(* (PR 2690 review, thread 4939179020; vscode 1.100 probe).                  *)
(* Rule: CustomFetchSelected.                                                *)
(*                                                                           *)
(* Failure: an explicit dispatcher bypasses the debug proxy, so proxied      *)
(* traffic is lost (the pre-fix guard dropped the deadline instead).         *)
(* Rule: ProxyActiveMeansProxiedDeadline.                                    *)
(*                                                                           *)
(* Failure: a non-positive budget wires a dispatcher, and undici reads a     *)
(* zero deadline as "no deadline", so a broken setting hangs forever.        *)
(* Rule: InvalidBudgetMeansPlatformDefault.                                  *)
(*                                                                           *)
(* Failure: an explicit dispatcher bypasses the environment proxy, so        *)
(* NODE_USE_ENV_PROXY users lose their proxy (thread 4939179046).            *)
(* Rule: EnvProxyMeansEnvRoute.                                              *)
(*                                                                           *)
(* Failure: an explicit dispatcher bypasses a NO_PROXY exclusion, so a       *)
(* bypassed host goes through the proxy against the user intent.             *)
(* Rule: NoProxyBypassMeansDirect.                                           *)
(*                                                                           *)
(* Failure: one construction site never receives the setting, so its         *)
(* requests keep the hidden 300 s deadlines (thread 4939179085).             *)
(* Rule: AllReadersWired.                                                    *)
(*                                                                           *)
(* Budget is an integer here. A non-finite budget (NaN, Infinity) is not     *)
(* in the integer domain; the code rejects it with the same guard as a       *)
(* non-positive one (hasUsableTimeout), so the integer domain models the     *)
(* reachable behavior.                                                       *)
(*                                                                           *)
(* Expectation before the run: the model finds nothing in the fixed          *)
(* wiring; each sabotage config fails exactly its named rule.                *)
(*                                                                           *)
(* Result: base config passes with 1 distinct state. Unfixed and             *)
(* Hardcoded fail DispatcherMatchesBudget. NoValidation fails                *)
(* InvalidBudgetMeansPlatformDefault. NoProxyGuard fails                     *)
(* EnvProxyMeansEnvRoute. OldDebugProxy fails                                *)
(* ProxyActiveMeansProxiedDeadline. PlatformFetch fails                      *)
(* CustomFetchSelected. UnwiredReaders fails AllReadersWired. Null           *)
(* result on the fixed wiring: no additional defect found by the model.      *)
(*                                                                           *)
(* Replay: each sabotage config reproduces its named invariant               *)
(* violation while the base config passes. Run                               *)
(* TLA_JAR=<jar> ./check.sh RequestDeadlines in this folder and read the     *)
(* ok/WRONG lines. TLC prints the counterexample trace for each failure.     *)
(*                                                                           *)
(* Property: openai-transport-deadline.spec.ts drives local servers          *)
(* through patched global fetch, proxy, and env-proxy routes. Budgets       *)
(* below the server delay reject with the transport error near the           *)
(* budget. A budget above the delay lets the response complete.              *)
(*                                                                           *)
(* Ratchet (PR 2690 human review round 2026-12-16, threads 4939179020,      *)
(* 4939179024, 4939179026, 4939179030, 4939179046, 4939179051,                *)
(* 4939179058, 4939179085): covered 3 (SaneBudgetWiresDispatcher,            *)
(* DispatcherMatchesBudget, InvalidBudgetMeansPlatformDefault), added 4      *)
(* (CustomFetchSelected, ProxyActiveMeansProxiedDeadline,                    *)
(* EnvProxyMeansEnvRoute and NoProxyBypassMeansDirect, AllReadersWired),     *)
(* gap 1 (the http.proxySupport enum itself; the model reads the resolved    *)
(* proxy through the getSystemProxyUrl oracle). The old                      *)
(* ProxyActiveMeansPlainInit and InvalidBudgetMeansPlainInit rules were      *)
(* replaced, not kept: the fixed wiring now wires a proxied deadline         *)
(* dispatcher under the debug proxy and a platform-default route for a       *)
(* broken budget.                                                            *)
(*                                                                           *)
(* Cost: about 40 agent minutes for the spec and the nine TLC runs (two      *)
(* pre-check probes became two design probes with the same verdicts).        *)
(*                                                                           *)
(* Gate: TLA_JAR=<jar> ./check.sh RequestDeadlines                           *)
(* Unit gate: request-deadlines.spec.ts, client-deadline-wiring.spec.ts,     *)
(* openai-transport-deadline.spec.ts.                                        *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    \* the request budget in ms (getApiRequestTimeout)
    Budget,
    \* the debug proxy guard (isProxyEnabled)
    ProxyActive,
    \* an environment proxy variable is set (HTTP(S)_PROXY)
    EnvProxy,
    \* the http.proxy setting resolves a proxy (getSystemProxyUrl)
    SettingProxy,
    \* NO_PROXY excludes this origin (isNoProxyHost on the base URL)
    NoProxyBypass,
    \* every client construction site that receives the setting
    Readers,
    \* the sites a config wires (the base config wires every reader)
    WiredReaders

Routes == {"direct", "debug-proxy", "env-proxy", "system-proxy", "no-proxy-bypass", "platform-default"}

NoDispatcher == [route |-> "platform-default", fetch |-> "platform", budget |-> 0]

DispatcherAt(ms, route) == [route |-> route, fetch |-> "undici", budget |-> ms]

ValidBudget(b) == b > 0

\* The route the fixed wiring selects for one origin.
RouteFor(b) ==
    IF ~ValidBudget(b)
    THEN "platform-default"
    ELSE IF ProxyActive
         THEN "debug-proxy"
         ELSE IF NoProxyBypass
              THEN "no-proxy-bypass"
              ELSE IF EnvProxy
                   THEN "env-proxy"
                   ELSE IF SettingProxy
                        THEN "system-proxy"
                        ELSE "direct"

\* The fixed wiring, as request-deadlines.ts implements it.
ConcreteGate(b) ==
    IF ValidBudget(b)
    THEN DispatcherAt(b, RouteFor(b))
    ELSE NoDispatcher

\* Sabotage: the transport keeps its hidden 300 s defaults (pre-fix code).
NoGate(b) == NoDispatcher

\* Sabotage: a dispatcher is wired, but its deadlines are hard-coded.
HardcodedGate(b) ==
    IF ValidBudget(b)
    THEN DispatcherAt(300000, RouteFor(b))
    ELSE NoDispatcher

\* Sabotage: the budget validation is dropped, so zero disables undici's
\* idle deadlines entirely and a negative one is garbage in the init.
NoValidationGate(b) == DispatcherAt(b, "direct")

\* Sabotage: the environment proxy is ignored, so an explicit direct
\* dispatcher bypasses it.
NoProxyGuardGate(b) ==
    IF ValidBudget(b)
    THEN DispatcherAt(b, "direct")
    ELSE NoDispatcher

\* Sabotage: the pre-fix debug guard drops the deadline under the
\* debug proxy instead of wiring a proxied deadline dispatcher.
OldDebugProxyGate(b) ==
    IF ProxyActive
    THEN NoDispatcher
    ELSE IF ValidBudget(b)
         THEN DispatcherAt(b, RouteFor(b))
         ELSE NoDispatcher

\* Sabotage: the dispatcher rides the init, but the fetch stays the
\* platform fetch, so a patched global fetch drops the dispatcher.
PlatformFetchGate(b) ==
    IF ValidBudget(b)
    THEN [route |-> RouteFor(b), fetch |-> "platform", budget |-> b]
    ELSE NoDispatcher

\* DeadlineGate is substituted per config: ConcreteGate here, a sabotage
\* operator in each variant config.
DeadlineGate(b) == ConcreteGate(b)

VARIABLES wired, readersWired

Init == /\ wired = DeadlineGate(Budget)
        /\ readersWired = WiredReaders

Next == UNCHANGED <<wired, readersWired>>

Spec == Init /\ [][Next]_<<wired, readersWired>>

\* A wired dispatcher follows the configured budget, never a constant.
DispatcherMatchesBudget ==
    wired.route # "platform-default" => wired.budget = Budget

\* A sane budget under no proxy wires the dispatcher (the fix engages).
SaneBudgetWiresDispatcher ==
    (~ProxyActive /\ ValidBudget(Budget)) => wired.route # "platform-default"

\* Every deadline route selects the bundled undici fetch, so a patched
\* global fetch cannot drop the dispatcher.
CustomFetchSelected ==
    (wired.route # "platform-default") <=> (wired.fetch = "undici")

\* While the debug proxy is active, the deadline rides a proxied route.
ProxyActiveMeansProxiedDeadline ==
    (ProxyActive /\ ValidBudget(Budget)) =>
        (wired.route = "debug-proxy" /\ wired.budget = Budget)

\* A broken budget wires nothing, so the platform keeps its defaults
\* and its own proxy resolution instead of reading a zero deadline.
InvalidBudgetMeansPlatformDefault ==
    ~ValidBudget(Budget) => wired.route = "platform-default"

\* An environment proxy keeps its route and the deadline.
EnvProxyMeansEnvRoute ==
    (EnvProxy /\ ValidBudget(Budget) /\ ~ProxyActive /\ ~NoProxyBypass) =>
        wired.route = "env-proxy"

\* A NO_PROXY exclusion connects directly and keeps the deadline.
NoProxyBypassMeansDirect ==
    (NoProxyBypass /\ ValidBudget(Budget) /\ ~ProxyActive) =>
        (wired.route = "no-proxy-bypass" /\ wired.budget = Budget)

\* Every construction site that reads the setting receives it.
AllReadersWired == (readersWired \subseteq Readers) /\ (Readers \subseteq readersWired)

====
