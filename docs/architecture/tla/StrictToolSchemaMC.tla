---- MODULE StrictToolSchemaMC ----
\* Model-checking settings and sabotage variants for StrictToolSchema.
\* Every variant cfg replaces one base-spec hook with an operator here and
\* must fail EXACTLY the invariant its comment names (review 4729339427:
\* the sabotage replacements live beside the model-checking settings, not
\* in the contract module).

EXTENDS StrictToolSchema

\* LegacyNull.cfg: the code before the fix - an optional property never
\* gains "null", and a declared "null" is stripped. Must fail
\* OptionalNullable.
NeverNullable(optional) == FALSE

\* LegacyPattern.cfg: the strip pass keeps the pattern keyword. Must fail
\* NoForbiddenKeyword.
KeepsPattern(declared) == declared

\* LegacyEnum.cfg: an optional enum property gains "null" in its type list,
\* but its enum keeps only the declared values, so the emitted schema still
\* rejects null. Must fail OptionalNullable - a type-only oracle cannot see
\* this failure, the acceptance oracle can.
NeverEnumNullable(optional) == FALSE

\* NoRecursion.cfg: the evaluator reports TRUE for any wrapper without
\* type/enum instead of recursing into the nested combinator. Must fail
\* OptionalNullable (its nested-wrapper case).
NaiveWrapperAccepts(inner) == TRUE

\* NoWrap.cfg: a multi-null-match oneOf is never wrapped, so null matches
\* two alternatives and exactly-one semantics reject it. Must fail
\* OptionalNullable (its multi-match case).
NeverWrapped(multi) == FALSE

\* NoWrappedInner.cfg: the wrap keeps the original's inner schema
\* untouched, so the strict constraints are lost. Must fail
\* WrappedInnerStrict.
SkipsWrappedInner(shape) == FALSE

\* KeepChangedOneOf.cfg: the stripped oneOf keeps exactly-one semantics and
\* accepts nothing. Must fail OneOfValuesKept.
NeverRelaxesOneOf(oneOf) == FALSE

\* KeepNotOneOf.cfg: the changed negation is kept in place; the stripped
\* branch then matches a value the original branch did not, and the
\* negation rejects it. Must fail NotOneOfValueKept.
KeepsChangedNot(changed) == FALSE

\* KeepNotOneOfViaMap.cfg: the map callback loses the strip fact, so the
\* changed negation is kept there too and rejects the zero-branch value.
\* Must fail NotOneOfValueKept.
KeepsChangedNotViaMap(changed) == FALSE

\* KeepChangedConditional.cfg: the branches stay; the stripped predicate
\* selects then for values the original routed to else, and the retained
\* then rejects them. Must fail CondValuesKept.
KeepsChangedConditional(changed) == FALSE

\* ConstVerdict.cfg: the evaluator reports a const pin as null-accepting
\* without checking the pinned value, so a negated pin reports
\* rejection, the caller appends a null alternative, and null matches
\* both oneOf branches. Must fail OptionalNullable (its negated-const
\* case).
SabotageConstAcceptsNull(pinIncludesNull) == TRUE

====
