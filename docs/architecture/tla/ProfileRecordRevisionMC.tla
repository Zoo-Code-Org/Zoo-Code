---- MODULE ProfileRecordRevisionMC ----
\* Model-checking settings for ProfileRecordRevision.
EXTENDS ProfileRecordRevision
QuotedMode == "Quoted"
RestoreBumpsMode == TRUE
TrustReadMode == TRUE
ValuesMode == "Values"
WritesLimit == 3
ValsSet == { "c", "n", "o" }
IdsSet == { "p", "q" }
====
