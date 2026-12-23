---- MODULE OfficeArchiveBudget ----
\* Source: checkOfficeArchive reads raw ZIP entries and their expanded chunks.
\* Sink: extractTextFromDOCX and extractTextFromXLSX call document parsers.
\* Failure: duplicate names hide extra raw entries, or one valid entry is rejected.
\* Invariants: over-count archives reject; valid archives pass; parser agrees.
\* Prior expectation: unique-name counting and per-entry caps fail fault models.
\* Cost: safe config 12 states passes; unique-name, entry-cap, and parser
\* mismatch faults fail at 13, 6, and 11 states. Real ZIP tests replay
\* the first two faults; the third models a different parser view.
\* Findings: #3012 Claude reviews, zero covered, three added, zero gaps.
\* Limit: entry names and expanded sizes are oracles; parser memory is not modeled.
EXTENDS Naturals
CONSTANTS CountRawEntries, TotalBudgetOnly, SameParser
VARIABLES scenario, index, counted, expanded, decision, parserExtra
vars == <<scenario, index, counted, expanded, decision, parserExtra>>

EntryCount(s) == IF s = "duplicates" THEN 3 ELSE 1
EntrySize(s, i) == IF s = "large" THEN 3 ELSE IF s = "bomb" THEN 5 ELSE 1
IsDuplicate(s, i) == s = "duplicates" /\ i = 1

Init == /\ scenario \in {"duplicates", "large", "bomb", "parserMismatch"}
        /\ index = 0 /\ counted = 0 /\ expanded = 0
        /\ decision = "pending"
        /\ parserExtra = (scenario = "parserMismatch" /\ ~SameParser)
ReadEntry == /\ decision = "pending" /\ index < EntryCount(scenario)
             /\ index' = index + 1
             /\ counted' = counted + IF CountRawEntries \/ ~IsDuplicate(scenario, index) THEN 1 ELSE 0
             /\ expanded' = expanded + EntrySize(scenario, index)
             /\ decision' = IF counted' > 2 \/ expanded' > 4
                              \/ (~TotalBudgetOnly /\ EntrySize(scenario, index) > 2)
                            THEN "reject" ELSE "pending"
             /\ UNCHANGED <<scenario, parserExtra>>
Finish == /\ decision = "pending" /\ index = EntryCount(scenario)
          /\ decision' = "accept"
          /\ UNCHANGED <<scenario, index, counted, expanded, parserExtra>>
Next == ReadEntry \/ Finish
Spec == Init /\ [][Next]_vars
TypeOK == /\ scenario \in {"duplicates", "large", "bomb", "parserMismatch"}
          /\ index \in 0..3 /\ counted \in 0..3 /\ expanded \in 0..5
          /\ decision \in {"pending", "reject", "accept"}
          /\ parserExtra \in BOOLEAN
RawCountRespected == (decision = "accept") => scenario # "duplicates"
ValidAccepted == (decision # "pending" /\ scenario = "large") => decision = "accept"
BombRejected == (decision # "pending" /\ scenario = "bomb") => decision = "reject"
NoUncheckedParserEntry == decision = "accept" => ~parserExtra
====
