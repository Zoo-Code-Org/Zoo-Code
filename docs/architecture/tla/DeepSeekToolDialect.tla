---- MODULE DeepSeekToolDialect ----
\* Models compileToolParametersForDeepSeek (src/api/transform/deepseek-tool-dialect.ts)
\* as applied by DeepSeekHandler.convertToolsForOpenAI (src/api/providers/deepseek.ts).
\* Source: a tool parameters schema entering the handler. Sink: the request tools array.
\* Failures (each invariant is the opposite of one): 1 an optional parameter
\* becomes required, endless retries (547 defect 1). 2 a gateway-rejected
\* keyword survives, strict compilation answers 422 (defect 2). 3 a removed
\* constraint leaves no hint (defect 3). 4 removing patternProperties with
\* additionalProperties: false leaves no valid instance (4712438380). 5 a oneOf
\* that lost its constraints accepts nothing (4712438393). 6 a not whose
\* predicate lost its constraint rejects every value (4712438405). 7 a
\* conditional whose if predicate changed keeps then: false (4713747391). 8 a
\* relaxed oneOf absorbs a sibling anyOf (4713747398). 9 a constraint inside
\* dependentSchemas survives uncompiled, answers 422 (4716476931). 10 a $ref-only
\* predicate kept although the target lost its constraint (4716476940). 11
\* removing patternProperties strands unevaluatedProperties: false
\* (4716476950). 12 removing contains strands unevaluatedItems: false
\* (4719419428). 13 a lone prefixItems is no complete evaluator (4719935091);
\* a retained items beside it is (4725679660). 14 a schema-valued
\* additionalProperties or unevaluatedProperties strands (4719336022). 15 an
\* applicator branch whose referenced target lost contains or patternProperties
\* strands the closed rules (4728045839). 16 a changed sibling branch
\* suppressed an unchanged branch's reference check (4732328304).
\* Invariants: RequiredPreserved, ForbiddenAbsent, ConstraintsRecorded,
\*             SatPreserved, SiblingConjunctKept, ArraySatKept,
\*             CondEvalRelaxed. The reference-relocation invariants live
\*             in DeepSeekRefRelocation.tla.
\* Expect: Fixed holds. ForceRequired fails RequiredPreserved. KeepPattern
\* fails ForbiddenAbsent. DropSilently fails ConstraintsRecorded. NotTighten,
\* KeepOneOf, KeepClosed, KeepConditional, KeepRefPredicate, KeepUnevaluated
\* and KeepUepSchema fail SatPreserved. AbsorbAnyOf fails SiblingConjunctKept.
\* KeepDependent fails ForbiddenAbsent. KeepContainsUneval and
\* KeepPrefixEvaluator fail ArraySatKept. KeepCondEvalLost fails
\* CondEvalRelaxed. Relocation sabotages live in DeepSeekRefRelocation.tla.
\* Replay: before this change the handler ran the strict sanitizer plus the
\* all-required rewrite, so RequiredPreserved failed on every optional
\* parameter. DeepSeek answered 400 missing required parameter on read_file
\* without limit or offset, and 422 on a pattern keyword the in-tree sanitizer does not strip.
\* Not modeled: per-node recursion (the depth-32 stop is pinned by the
\* deep-schema test), work counts (4714821172, 4719419419, 4728045838 - not
\* expressible here; timing tests), surrogate sanitization, strict-flag
\* plumbing, MCP name checks, prototype-key fidelity (4712438384, JSON.parse
\* regression test), and the dependentSchemas and direct-$ref evaluation-loss
\* relaxations added in round 7 (a per-map input would double the state count
\* again; pinned by the unit regressions). The relocation subsystem is
\* modeled in DeepSeekRefRelocation.tla.
\* Property tests: src/api/providers/__tests__/deepseek.spec.ts (tool dialect block).
\* Result: Fixed holds in 8388608 states (R20 inputs; 16777216 generated, one fingerprint-collision pair). Every sabotage
\* below fails for its own defect: KeepClosed via the additionalProperties form (4732328294), KeepUnevaluated via the
\* uep:false form, KeepCondEvalLost via the conditional route, KeepPrefixEvaluator via the lone partial prefix.
\* Cost: the base run takes minutes. Agent time is not measured.
\* Review ratchet: R2 1 added (4712438380, 4712438393, 4712438405), 1 gap
\* (4712438384 JS __proto__, JSON.parse regression test). R3 2 added
\* (4713747391, 4713747398). R5 3 added (4716476931, 4716476940, 4716476950).
\* R6 2 added (4719419428; 4719419419 gap: work count, timing test). R7 2
\* added (4719935091, 4719336022). R8 1 added (6089521528). R9 3 added
\* (4723722021, 4723722028, 4723722038). R10 2 added (4724111350,
\* 4724111355). R11 1 added (4724550474). R12 relocation moved to
\* DeepSeekRefRelocation.tla, 1 added there (4725327182, 4725307765). R13 1
\* added (4725679660, ArraySatKept). R14 (4726104161, 4726104165) 2 added: a
\* dropped or evaluation-losing conditional branch relaxes the stranded
\* unevaluatedProperties rule (CondEvalRelaxed); a changed child branch
\* carrying contains relaxes the stranded unevaluatedItems rule
\* (ArraySatKept). 0 covered, 0 gap. R15 (4726390999) 1 covered:
\* childContains2 already admits a contains carried behind a $ref, so the
\* walk's reference following is a code conformance fix pinned by the
\* referenced-case unit regression. R16 (4728045839) 2 added: childRefContains2
\* - an UNCHANGED child applicator branch whose referenced target lost
\* contains relaxes the stranded unevaluatedItems rule (ArraySatKept);
\* childRefPat2 - the patternProperties counterpart relaxes the stranded
\* unevaluatedProperties rule (SatPreserved). 1 gap (4728045838): the
\* boundedness of the evaluation-loss walks is a work count, not expressible
\* here - the iterative worklist is pinned by the 120000-alias regression
\* test. R17 (round 7, reviews 4728409055, 4729339412, 4729339416,
\* 4729339418, 4729342921, 4729342924) 1 added: branchChanged2 - the
\* reference-only array relaxation applies only with no changed sibling
\* branch (ArraySatKept, uiRelaxed). 5 spec findings fixed: KeepClosed,
\* KeepUnevaluated, KeepCondEvalLost and KeepPrefixEvaluator fail for their
\* own defect only, and the module is under 300 lines again. 1 gap: the
\* dependentSchemas and direct-$ref evaluation-loss fixes need per-map inputs
\* that double the state count again; pinned by unit regressions. R19
\* (reviews 4732328283-4732328304) 1 covered: 4729342924's gate leaves
\* Decisions after the compiler learned per-branch reference checks;
\* ClosedPart selects the closed keyword first, so KeepClosed fails via
\* apRelaxed. Unit regressions: 4732328316 depth, 4732328322 dependentSchemas,
\* 4732328331 kept branch, 4732328339 repair siblings, 4732328344 literals, 4732328311 pointer walk. 0 gap.
\* R20 (round 11, reviews 4732752800-4732752823): KeepClosed overrides only
\* apRelaxed (uep forms stay with KeepUnevaluated and KeepUepSchema);
\* branchChanged2 removed, nothing read it, states halved, the mixed-branch
\* unit regression stays. 1 gap (4732752820): prefixItems-entry loss is
\* item-level; pinned by unit regressions.

CONSTANT Variant                  \* "Fixed", "ForceRequired", "KeepPattern",
                                  \* "DropSilently", "NotTighten", "KeepOneOf",
                                  \* "KeepClosed", "KeepConditional", "AbsorbAnyOf",
                                  \* "KeepDependent", "KeepRefPredicate",
                                  \* "KeepUnevaluated", "KeepContainsUneval",
                                  \* "KeepPrefixEvaluator", "KeepUepSchema",
                                  \* "KeepCondEvalLost"

VARIABLE in

REJECTED == {"pattern", "minLength", "minItems"}

\* One optional property (2) next to a required one (1). kw2: rejected keywords
\* on the optional property. not2/childKw: a not whose child carries a keyword.
\* oneOf2/branchKw: two pattern-distinguished branches. closed2: a closed object
\* legal only through patternProperties. cond2/ifKw: a keyword in the if
\* predicate. anyOf2: an unchanged anyOf sibling. dep2: the keyword inside a
\* dependentSchemas entry. ref2: a predicate whose child is only a $ref to a
\* kw2 target. uneval2: the closed rule as unevaluatedProperties: false.
\* containsClosed2: the closed-array rule with contains. arrEvaluator2: a
\* second complete items evaluator. partialPrefix2: a partial prefixItems.
\* uepSchema2: the closed rule as a schema-valued unevaluatedProperties rule.
\* condEvalLost2: the changed conditional dropped a branch that evaluated keys.
\* childContains2: a changed INSTANCE-LEVEL branch carried contains.
\* childRefContains2: an UNCHANGED instance-level branch references a target
\* that lost contains. childRefPat2: the same route for a lost
\* patternProperties. A prefixItems ENTRY's target loss is not an input here.
Inputs == [req2 : BOOLEAN, kw2 : SUBSET REJECTED, not2 : BOOLEAN,
           childKw : BOOLEAN, oneOf2 : BOOLEAN, branchKw : BOOLEAN,
           closed2 : BOOLEAN, cond2 : BOOLEAN, ifKw : BOOLEAN,
           anyOf2 : BOOLEAN, dep2 : BOOLEAN, ref2 : BOOLEAN,
           uneval2 : BOOLEAN, containsClosed2 : BOOLEAN,
           arrEvaluator2 : BOOLEAN, partialPrefix2 : BOOLEAN,
           uepSchema2 : BOOLEAN, condEvalLost2 : BOOLEAN,
           childContains2 : BOOLEAN, childRefContains2 : BOOLEAN,
           childRefPat2 : BOOLEAN]

Required(i) == {1} \union (IF i.req2 THEN {2} ELSE {})

\* The compiled output for this input. Fixed drops a negation only when its
\* child lost a constraint or a referenced target changed, moves a oneOf only
\* when a branch (or a referenced branch target) changed, relaxes
\* additionalProperties and unevaluatedProperties only under removed
\* patternProperties (false becomes true; a schema-valued rule re-admits the
\* removed pattern rules), relaxes a retained unevaluatedItems restriction only
\* under a removed contains, a changed child branch that carried contains, or
\* an UNCHANGED instance-level branch whose referenced target lost contains - checked per
\* branch (4729342924, 4732328304) - with no retained items (a retained items
\* evaluates every index, 4725679660; only a lone partial prefixItems is
\* incomplete, 4726104165), drops the branches of a conditional whose if
\* predicate (or a referenced target) changed while the bare predicate stays
\* (4725679712), relaxes the stranded closed rule when the dropped branch or
\* the stripped predicate evaluated keys (4726104161), and always keeps an
\* anyOf sibling as its own constraint. ForceRequired is the old all-required
\* rewrite. KeepPattern leaves every keyword; DropSilently removes without a
\* note; NotTighten, KeepOneOf, KeepClosed, KeepConditional, AbsorbAnyOf,
\* KeepDependent, KeepRefPredicate, KeepUnevaluated, KeepContainsUneval,
\* KeepPrefixEvaluator, KeepUepSchema and KeepCondEvalLost each keep exactly
\* one tightened construct (the construct their invariant pins).
Decisions(i) ==
    LET refChanged == i.ref2 /\ i.kw2 # {}
    IN LET fixed ==
        [required |-> Required(i), kept |-> {}, noted |-> i.kw2,
         notDropped |-> i.not2 /\ (i.childKw \/ refChanged),
         overlapSafe |-> i.oneOf2 /\ (i.branchKw \/ refChanged),
         apRelaxed |-> i.closed2 /\ ~i.uneval2 /\ ~i.uepSchema2,
         uepRelaxed |-> (i.closed2 /\ i.uneval2 /\ ~i.uepSchema2)
                        \/ (i.cond2 /\ i.condEvalLost2)
                        \/ i.childRefPat2,
         uepSchemaKept |-> i.closed2 /\ i.uepSchema2,
         condRelaxed |-> i.cond2 /\ (i.ifKw \/ refChanged),
         siblingKept |-> TRUE,
         uiRelaxed |-> (i.containsClosed2 \/ i.childContains2 \/ i.childRefContains2)
                       /\ ~i.arrEvaluator2]
    IN CASE Variant = "ForceRequired" ->
        [fixed EXCEPT !["required"] = {1, 2}]
    [] Variant = "KeepPattern" ->
        [fixed EXCEPT !["kept"] = i.kw2, !["notDropped"] = FALSE,
         !["overlapSafe"] = FALSE, !["apRelaxed"] = FALSE,
         !["uepRelaxed"] = FALSE]
    [] Variant = "DropSilently" ->
        [fixed EXCEPT !["noted"] = {}]
    [] Variant = "NotTighten" ->
        [fixed EXCEPT !["notDropped"] = FALSE]
    [] Variant = "KeepOneOf" ->
        [fixed EXCEPT !["overlapSafe"] = FALSE]
    [] Variant = "KeepClosed" ->
        [fixed EXCEPT !["apRelaxed"] = FALSE]
    [] Variant = "KeepConditional" ->
        [fixed EXCEPT !["condRelaxed"] = FALSE]
    [] Variant = "AbsorbAnyOf" ->
        [fixed EXCEPT !["siblingKept"] = FALSE]
    [] Variant = "KeepDependent" ->
        [fixed EXCEPT !["kept"] = IF i.dep2 THEN i.kw2 ELSE {}]
    [] Variant = "KeepRefPredicate" ->
        [fixed EXCEPT !["notDropped"] = i.not2 /\ i.childKw,
                      !["overlapSafe"] = i.oneOf2 /\ i.branchKw,
                      !["condRelaxed"] = i.cond2 /\ i.ifKw]
    [] Variant = "KeepUnevaluated" ->
        [fixed EXCEPT !["uepRelaxed"] = (i.cond2 /\ i.condEvalLost2) \/ i.childRefPat2]
    [] Variant = "KeepContainsUneval" ->
        [fixed EXCEPT !["uiRelaxed"] = FALSE]
    [] Variant = "KeepPrefixEvaluator" ->
        [fixed EXCEPT !["uiRelaxed"] = (i.containsClosed2 \/ i.childContains2
                                        \/ i.childRefContains2)
                                      /\ ~i.arrEvaluator2 /\ ~i.partialPrefix2]
    [] Variant = "KeepUepSchema" ->
        [fixed EXCEPT !["uepSchemaKept"] = FALSE]
    [] Variant = "KeepCondEvalLost" ->
        [fixed EXCEPT !["uepRelaxed"] = (i.closed2 /\ i.uneval2 /\ ~i.uepSchema2)
                                       \/ i.childRefPat2]
    [] OTHER -> fixed

TypeOK ==
    /\ Decisions(in).required \subseteq {1, 2}
    /\ Decisions(in).kept \subseteq REJECTED
    /\ Decisions(in).noted \subseteq REJECTED
    /\ Decisions(in).notDropped \in BOOLEAN
    /\ Decisions(in).overlapSafe \in BOOLEAN
    /\ Decisions(in).apRelaxed \in BOOLEAN
    /\ Decisions(in).uepRelaxed \in BOOLEAN
    /\ Decisions(in).uepSchemaKept \in BOOLEAN
    /\ Decisions(in).condRelaxed \in BOOLEAN
    /\ Decisions(in).siblingKept \in BOOLEAN
    /\ Decisions(in).uiRelaxed \in BOOLEAN

Init == in \in Inputs
Next == UNCHANGED in
Spec == Init /\ [][Next]_in

\* Safety: optionality survives compilation.
RequiredPreserved == Decisions(in).required = Required(in)

\* Safety: no gateway-rejected keyword reaches the request.
ForbiddenAbsent == Decisions(in).kept = {}

\* Safety: every removed constraint stays visible to the model.
ConstraintsRecorded == Decisions(in).noted = in.kw2

\* v2 is a valid instance of the input schema: it satisfies the string
\* constraints (including any kept keyword), it is not excluded by the
\* not-child's original predicate, it matches exactly one input oneOf branch,
\* and its object key is legal through patternProperties. SatPreserved says
\* compilation keeps v2 valid: the compiler may relax, never tighten.
NotPart(i) ==
    IF ~i.not2 THEN TRUE
    ELSE IF Decisions(i).notDropped THEN TRUE
    ELSE IF Variant = "KeepPattern" THEN TRUE
    ELSE IF i.ref2 /\ i.kw2 # {} THEN FALSE
    ELSE i.childKw = FALSE

OneOfPart(i) ==
    IF ~i.oneOf2 THEN TRUE
    ELSE IF Decisions(i).overlapSafe THEN TRUE
    ELSE IF Variant = "KeepPattern" THEN TRUE
    ELSE IF i.ref2 /\ i.kw2 # {} THEN FALSE
    ELSE i.branchKw = FALSE

ClosedPart(i) ==
    IF ~i.closed2 THEN TRUE
    ELSE IF Variant = "KeepPattern" THEN TRUE
    ELSE IF i.uepSchema2 /\ ((i.cond2 /\ i.condEvalLost2) \/ i.childRefPat2) THEN Decisions(i).uepRelaxed
    ELSE IF i.uepSchema2 THEN Decisions(i).uepSchemaKept
    ELSE IF i.uneval2 THEN Decisions(i).uepRelaxed
    ELSE Decisions(i).apRelaxed

\* v2 does not match the original if predicate when ifKw holds: the
\* conditional keeps accepting it only when compilation relaxed it or the
\* predicate never lost a keyword.
CondPart(i) ==
    IF ~i.cond2 THEN TRUE
    ELSE IF Decisions(i).condRelaxed THEN TRUE
    ELSE IF Variant = "KeepPattern" THEN TRUE
    ELSE IF i.ref2 /\ i.kw2 # {} THEN FALSE
    ELSE i.ifKw = FALSE

SatPreserved == NotPart(in) /\ OneOfPart(in) /\ ClosedPart(in) /\ CondPart(in)

\* Safety: relaxed oneOf alternatives stay one separate conjunct, so an
\* unchanged anyOf sibling keeps applying on its own (a value it rejects
\* stays rejected).
SiblingConjunctKept ==
    IF Decisions(in).overlapSafe /\ in.anyOf2 THEN Decisions(in).siblingKept
    ELSE TRUE

\* Safety (reviews 4719419428, 4719935091, 4725679660, 4726104165,
\* 4728045839, 4729342924, 4732328304): a removed contains with no retained
\* items evaluator relaxes the stranded unevaluatedItems: false, so the array
\* keeps accepting the items the original accepted. The same loss arrives
\* through a changed child branch that carried contains, and through an
\* UNCHANGED branch whose referenced target lost contains - checked per
\* branch since round 9, so a changed sibling no longer suppresses it. A
\* retained items evaluates every index, so with one the restriction is
\* ordinary and stays; a lone partial prefixItems evaluates only its listed
\* positions, so the restriction relaxes; a prefixItems ENTRY's own loss
\* evaluates the item sub-instance and relaxes nothing here (4732752820).
ArraySatKept ==
    ((in.containsClosed2 \/ in.childContains2 \/ in.childRefContains2) /\ ~in.arrEvaluator2)
    => Decisions(in).uiRelaxed

\* Safety (review 4726104161): a changed conditional whose dropped branch or
\* stripped predicate evaluated keys strands a retained unevaluatedProperties
\* rule just like a removed patternProperties rule does - the rule relaxes; a
\* closed object with no changed conditional keeps it.
CondEvalRelaxed ==
    (in.cond2 /\ in.condEvalLost2) => Decisions(in).uepRelaxed

====
