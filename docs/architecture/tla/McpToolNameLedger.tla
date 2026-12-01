---- MODULE McpToolNameLedger ----
\* Models buildMcpToolName and parseMcpToolName in src/utils/mcp-name.ts.
\* Source: buildMcpToolName(server, tool) builds the function name the model sees.
\* Sink: parseMcpToolName(functionName) splits that name back into server and tool.
\* Failure 1 (issue 2338): sanitizeMcpName deletes dots, so a server
\* "Sv.m" becomes "Svm" on the wire; the split returns a server that
\* does not exist, and the call fails or routes wrong.
\* Failure 2: a call gets a pair that no advertisement put under that
\* name, and the dispatch invents a server or tool.
\* Failure 3 (CR thread 4712051715): two live scopes advertise one
\* function name for two different pairs, "one.server"/"tool" and
\* "oneserver"/"tool". One name for two live pairs is ambiguous:
\* resolution must never pick one scope's pair, because that routes
\* the other scope's calls to the wrong server.
\* Failure 4 (CR thread 4727751392): the conflict outliving its scopes.
\* The pre-fix ledger marked a name conflicted for the whole process,
\* and McpHub is long-lived: a rename never restarts the host, so after
\* the old scope ends the survivor alone is advertised yet calls stay
\* refused. The fix scopes each record to its build: a record carries
\* its scope token, McpHub ends the previous generation's scope when
\* the server list changes, and resolution follows the live scopes
\* only. One live pair resolves again; scopes-all-ended still resolves
\* to the one lifetime pair; two live pairs, or two lifetime pairs with
\* no live pair, refuse.
\* Failure 5 (CR thread 4728243023): a build racing past its scope's
\* end. The build reads the token, the scope ends, and the record lands
\* under the ended token. endMcpToolAliasScope strips only records that
\* exist when it runs, so the late record would count as advertised
\* forever and make a live hub's later ad ambiguous. The fix refuses
\* records under an ended scope.
\* Invariants: ExactRoundTrip (a resolved pair was advertised under
\* that exact name; a call refuses only a name that must not resolve
\* now; split stays the fallback for unknowns). FirstPairStable (a
\* pair switch demands a scope end). AmbiguousNamesRefuse (an
\* ambiguous call refuses). ActiveScopeResolves (CR 4727751392: one
\* live pair resolves to it; ending one of two conflicting scopes
\* restores the survivor). HoldsAreLive (CR 4728243023: no record
\* under an ended scope; the model attempts that record, so it checks
\* the guard). ReadsAreCreated (a pending build holds only a created
\* token). NoTokenReuse (CR 4729026195: an ended token never relives).
\* Expected before the fixes: StaleConflict fails on the call after
\* the old scope ended; StaleRecord fails on a record no end strips.
\* Sanitize is an oracle: TLC tries every wire mapping; invariants hold
\* for all. No state bound: the reachable space stays small on its own
\* (17,424 distinct states, about one second), so the old cardinality
\* cap on built was dead weight and is gone (CR thread 4747545596).
\* Actions: Advertise (synchronous build: record under a live scope in
\* one step), ReadScope (a build reads the current token), LateRecord
\* (the pending build records under the scope it read; the guard
\* refuses an ended scope), NewScope (a new generation; handoff and a
\* second hub can keep two scopes live; an ended token never relives),
\* EndScope (holds drop, the scope stops being live; no holds needed),
\* Call (the model calls one advertised name).
\* Model-checking controls live in McpToolNameLedgerMC.tla (AGENTS.md rule 6).
\* | Config                       | Variant                              | Verdict |
\* | McpToolNameLedger.cfg        | implemented behavior                 | holds (17,424 distinct states) |
\* | ...NoLedger.cfg / ...NoRecord.cfg | parse splits / no records | fails ExactRoundTrip (split run) |
\* | ...LastWins.cfg              | each build overwrites the holds      | fails FirstPairStable (split run) |
\* | ...NoRefuse.cfg              | first-wins without conflict refusal  | fails AmbiguousNamesRefuse (split run) |
\* | ...RefuseAll.cfg             | sink refuses every advertised name   | fails ExactRoundTrip after Call (split run) |
\* | ...StaleConflict.cfg         | pre-fix permanent conflict           | fails ActiveScopeResolves (split run) |
\* | ...StaleRecord.cfg           | late build records under ended scope | fails HoldsAreLive (split run) |
\* Found: StaleConflict fails on the call after EndScope drops the old
\* generation's hold: unambiguous at call time, yet the name refuses.
\* Round 4 moved the restoration through two scopes holding together
\* (CR thread 4728243021).
\* Review (PR 2669, 2026-11-26): 1 added (AmbiguousNamesRefuse, CR
\* 4712051715), 1 restructured (LedgerMode to the MC module, CR
\* 4712051706), 1 gap (CR 4712051724: the "__" echo rewrite unmodeled,
\* pinned by NativeToolCallParser.spec).
\* Review (PR 2669 round 2, 2026-11-27): 2 added (CR 4713678630:
\* ExactRoundTrip requires a result for an unambiguous call, pinned by
\* RefuseAll; CR 4713678633: LastWins accumulates pairs and sets
\* firstPair, failing FirstPairStable on the overwrite), 2 gaps (CR
\* 4713678648: echo forms unmodeled, pinned by mcp-name-ledger.spec.ts;
\* CR 4713678638: ledger isolation pinned by NativeToolCallParser).
\* Review (PR 2669 round 3, 2026-11-28): 2 added (CR 4727751392:
\* ActiveScopeResolves plus scope records with EndScope, pinned by
\* StaleConflict), 1 restructured (read-time resolution over holds).
\* Review (PR 2669 round 4, 2026-11-28): 2 added (CR 4728243023:
\* HoldsAreLive and StaleRecord pin the build-after-dispose race; the
\* ledger refuses records under an ended scope, pinned by
\* mcp-name-ledger.spec.ts), 2 restructured (CR 4728243021: live scopes
\* became a set, so ending one of two holders restores the survivor;
\* CR 4728243016: RefuseAll.cfg drops ActiveScopeResolves, masking).
\* Review (PR 2669 round 5, 2026-11-28): 2 added (CR 4729026189: the
\* model attempts the late record - ReadScope, LateRecord and the
\* RecordAttempt guard, so HoldsAreLive checks the rejection; CR
\* 4729026190: EndScope needs no hold, so a scope can end before its
\* first ad and an attempted first record adds nothing), 2
\* restructured (CR 4729026187: NoRefuse.cfg drops ActiveScopeResolves,
\* which a first-wins sink fails once a conflicting scope ends, so the
\* run names AmbiguousNamesRefuse; CR 4729026195: StaleRecord records
\* under a scope the build actually read and NewScope never revives an
\* ended token: trace is create, end, late record), 1 covered (CR
\* 4729026198: the hub skips the alias-scope rotation after dispose;
\* HoldsAreLive and the production guard pin it).
\* Review (PR 2669 round 6, 2026-12-01, human reviewer edelauna): 3
\* restructured (CR 4747545596: the cardinality bound on built was dead
\* weight - the same 17,424 distinct states in about one second without
\* it - so the bound and every cfg CONSTRAINT line are gone and the cost
\* comments now carry the measured numbers; CR 4747545607: RecordNoRefuse
\* was identical to Record, removed with its cfg substitution, the
\* NoRefuse sabotage now only swaps the sink; CR 4747545601: the header
\* count and Not-modeled list updated), 0 added.
\* Not modeled: normalizeMcpToolName separator repair, echo forms, the
\* 64-char truncation, tool execution, unscoped records (the ledger's
\* UNSCOPED bucket for hub-less builds and the ToolRouter ranking path;
\* every modeled record carries a scope). Tests: mcp-name-ledger.spec.ts
\* (restoration across scope end; late-record refusal) and McpHub.spec.ts
\* (no rotation after dispose). Cost: base and sabotages each finish in
\* seconds on this rig.

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Servers, Tools, WireNames, Scopes

VARIABLES san, pairs, holds, firstPair, live, read, ended, built, callF, callRes, callAmb, reScoped
\* san: the sanitize oracle, one wire form per original name. pairs:
\* function name -> the pairs ever advertised under it.
\* holds: the <<name, pair, scope>> triples still advertised; a triple
\* drops out when its scope ends; an ended scope records nothing.
\* live: the scopes whose builds are current. During a handoff the new
\* scope starts before the old ends, and a second hub holds its own, so
\* two scopes can be live together; Init admits one scope or two.
\* read: the scopes pending builds read, not recorded yet; a scope
\* can end between read and record (CR 4729026189). ended: scopes
\* that ended; a token never relives (CR 4729026195).
\* firstPair: the pair each name recorded first. built: every ad.
\* callF, callRes: the probe. callAmb: the called name must not
\* resolve now. reScoped: a scope holding a pair has ended. One call.

vars == <<san, pairs, holds, firstPair, live, read, ended, built, callF, callRes, callAmb, reScoped>>

Names == Servers \cup Tools
AnyPair == (Names \cup WireNames) \X (Names \cup WireNames)
NullPair == <<"<", ">">>  \* sentinel: these chars never occur in any name
Fnames == {"mcp--" \o sw \o "--" \o wt : sw \in WireNames, wt \in WireNames}
None == "NONE"
Triples == {<<f, p, sc>> : f \in Fnames, p \in AnyPair, sc \in Scopes}

Sep3(sw, wt) == "mcp--" \o sw \o "--" \o wt

\* The legacy sink: split the wire name; it loses what the sanitizer lost.
WireS(f) == CHOOSE ws \in {w \in WireNames : \E wt \in WireNames : Sep3(w, wt) = f} :
                TRUE
WireT(f) == CHOOSE wt \in {w \in WireNames : \E ws \in WireNames : Sep3(ws, w) = f} :
                TRUE
SplitOnly(f) == <<WireS(f), WireT(f)>>

\* The pairs of a name that live scopes still advertise.
Active(f) == {p \in pairs[f] : \E sc \in live : <<f, p, sc>> \in holds}

\* The resolution the sink hands back. One live pair wins; with no
\* live pair, one lifetime pair still resolves across scope ends; two
\* live pairs, or two lifetime pairs with no live pair, refuse.
Resolved(f) ==
    IF Cardinality(Active(f)) > 1 THEN NullPair
    ELSE IF Active(f) # {} THEN CHOOSE p \in Active(f) : TRUE
    ELSE IF Cardinality(pairs[f]) = 1 THEN CHOOSE p \in pairs[f] : TRUE
    ELSE IF pairs[f] = {} THEN SplitOnly(f)
    ELSE NullPair

ReadL(f) == Resolved(f)

\* Two live pairs fight, or all scopes ended leaving two lifetime pairs.
AmbiguousNow(f) == Cardinality(Active(f)) > 1 \/ (Active(f) = {} /\ Cardinality(pairs[f]) > 1)

\* The pair joins the lifetime set and the scope takes a hold on it.
Record(pr, hd, fp, f, nm, tl, sc) ==
    LET np == pr[f] \cup {<<nm, tl>>}
    IN << [pr EXCEPT ![f] = np],
          hd \cup {<<f, <<nm, tl>>, sc>>},
          IF fp[f] = NullPair THEN [fp EXCEPT ![f] = <<nm, tl>>] ELSE fp >>

Init == \E oracle \in [Names -> WireNames] :
    /\ san = oracle
    /\ pairs = [fnm \in Fnames |-> {}]
    /\ holds = {}
    /\ firstPair = [fnm \in Fnames |-> NullPair]
    /\ live \in {S \in SUBSET Scopes : S # {}}
    /\ read = {}
    /\ ended = {}
    /\ built = {}
    /\ callF = None
    /\ callRes = NullPair
    /\ callAmb = FALSE
    /\ reScoped = [fnm \in Fnames |-> FALSE]

\* One advertisement: the pair joins the lifetime set, the scope holds it.
AdvertiseUnder(nm, tl, sc) ==
    LET rec == Record(pairs, holds, firstPair, Sep3(san[nm], san[tl]), nm, tl, sc)
    IN /\ pairs' = rec[1]
       /\ holds' = rec[2]
       /\ firstPair' = rec[3]
       /\ built' = built \cup {[f |-> Sep3(san[nm], san[tl]), srv |-> nm, tl |-> tl]}
       /\ UNCHANGED <<callF, callRes, callAmb, san, reScoped, live, read, ended>>

\* The synchronous build path: read the token and record in one step.
Advertise(nm, tl) == \E sc \in live : AdvertiseUnder(nm, tl, sc)

\* A build reads the current token; the record lands later, so the
\* scope can end between the two (CR 4729026189).
ReadScope == \E sc \in live :
    /\ read' = read \cup {sc}
    /\ UNCHANGED <<san, pairs, holds, firstPair, built, live, ended,
                  callF, callRes, callAmb, reScoped>>

\* The pending build offers its pair under the scope it read. The
\* ledger refuses a record under an ended scope: no hold joins it
\* (HoldsAreLive, CR 4728243023); a live scope records normally.
RecordAttempt(nm, tl, sc) ==
    IF sc \in live
    THEN AdvertiseUnder(nm, tl, sc)
    ELSE UNCHANGED <<san, pairs, holds, firstPair, built, live, ended, read,
                    callF, callRes, callAmb, reScoped>>

LateRecord(nm, tl) == \E sc \in read : RecordAttempt(nm, tl, sc)

\* The server list changed or the hub went away: the scope's holds end
\* and it stops being live; names it held may resolve to their
\* survivor again. A scope can end before its first advertisement (CR
\* 4729026190), so an end with no holds drops nothing.
EndScope(sc) ==
    /\ sc \in live
    /\ LET dropped == {h \in holds : h[3] = sc}
       IN /\ holds' = holds \ dropped
          /\ reScoped' = [fnm \in Fnames |->
                          IF \E h \in dropped : h[1] = fnm THEN TRUE ELSE reScoped[fnm]]
          /\ live' = live \ {sc}
          /\ ended' = ended \cup {sc}
          /\ UNCHANGED <<san, pairs, firstPair, built, read, callF, callRes, callAmb>>

\* A new generation starts; the old scope may still be live (handoff,
\* or a second hub, CR 4728243021). An ended token never revives (CR
\* 4729026195).
NewScope ==
    \E fresh \in Scopes \ (live \cup ended) :
        /\ live' = live \cup {fresh}
        /\ UNCHANGED <<san, pairs, holds, firstPair, built, ended, read,
                      callF, callRes, callAmb, reScoped>>

\* The model calls one shown name, once; the snapshot is in the state.
Call == callF = None /\ \E rec \in built :
    /\ callF' = rec.f
    /\ callRes' = ReadL(rec.f)
    /\ callAmb' = AmbiguousNow(rec.f)
    /\ UNCHANGED <<san, pairs, holds, firstPair, live, built, read, ended, reScoped>>

Next == (\E nm \in Servers : \E tl \in Tools : Advertise(nm, tl))
        \/ (\E sc \in live : EndScope(sc))
        \/ NewScope
        \/ ReadScope
        \/ (\E nm \in Servers : \E tl \in Tools : LateRecord(nm, tl))
        \/ Call

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ san \in [Names -> WireNames]
    /\ \A fnm \in Fnames : pairs[fnm] \subseteq AnyPair
    /\ holds \subseteq Triples
    /\ \A fnm \in Fnames : firstPair[fnm] \in AnyPair \cup {NullPair}
    /\ live \subseteq Scopes
    /\ read \subseteq Scopes
    /\ ended \subseteq Scopes
    /\ built \subseteq [f : Fnames, srv : Servers, tl : Tools]
    /\ (callF = None \/ callF \in Fnames)
    /\ callRes \in AnyPair \cup {NullPair}
    /\ callAmb \in BOOLEAN
    /\ reScoped \in [Fnames -> BOOLEAN]

\* Safety 1: a resolved pair was advertised under that exact name, and
\* a call refuses only a name that must not resolve now; a blanket
\* refusal satisfies the rule while never round-tripping (CR 4713678630).
ExactRoundTrip ==
    \/ callF = None
    \/ (callAmb /\ callRes = NullPair)
    \/ \E rec \in built :
        /\ rec.f = callF
        /\ rec.srv = callRes[1]
        /\ rec.tl = callRes[2]

\* Safety 2: a switched resolution demands a scope end for that name;
\* overwriting a live name's holds switches with no end (CR 4713678633).
FirstPairStable == \A fnm \in Fnames : pairs[fnm] # {} =>
    ((Resolved(fnm) # NullPair /\ Resolved(fnm) # firstPair[fnm]) => reScoped[fnm])

\* Safety 3: an ambiguous-at-call-time call resolves to nothing;
\* callAmb snapshots the ambiguity at call time.
AmbiguousNamesRefuse == callAmb => callRes = NullPair

\* Safety 4 (CR thread 4727751392): a name with exactly one live pair
\* resolves to it; ending one of two conflicting scopes restores the
\* survivor (CR 4728243021). Reads the sink, so a sink sabotage
\* cannot pass vacuously.
ActiveScopeResolves == \A fnm \in Fnames :
    Cardinality(Active(fnm)) = 1 => ReadL(fnm) \in Active(fnm)

\* Safety 5 (CR thread 4728243023): no record counts as advertised
\* under an ended scope; the model attempts that record (CR 4729026189).
HoldsAreLive == \A h \in holds : h[3] \in live

\* Safety 6 (CR thread 4729026189): a pending build only holds a token
\* it read while the scope was live; the scope is live or ended now.
ReadsAreCreated == read \subseteq live \cup ended

\* Safety 7 (CR thread 4729026195): an ended token never goes live again.
NoTokenReuse == \A sc \in live : sc \notin ended

====
