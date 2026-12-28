---- MODULE OpenAiAstraCatalogMC ----
\* These fixtures record the two Astra entries. Fault changes only the 6.3 entry.
EXTENDS OpenAiAstraCatalog
CONSTANT Fault
Models == {"gpt-6.2-astra", "gpt-6.3-astra"}
Broken(m, field) == m = "gpt-6.3-astra" /\ Fault = field
NativeFixture == [m \in Models |->
    [window |-> IF Broken(m, "native-window") THEN 872000 ELSE 1050000,
     priorityInput |-> IF Broken(m, "priority-price") THEN 8 ELSE 16,
     longTiers |-> IF Broken(m, "priority-tier") THEN {"default"} ELSE {"default", "priority"}]]
CodexFixture == [m \in Models |->
    [window |-> IF Broken(m, "codex-window") THEN 1050000 ELSE 872000]]
====
