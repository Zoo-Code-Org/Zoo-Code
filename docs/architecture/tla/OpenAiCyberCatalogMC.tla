---- MODULE OpenAiCyberCatalogMC ----
\* These fixtures record the two Cyber entries. Fault changes one recorded field.
EXTENDS OpenAiCyberCatalog
CONSTANT Fault
Models == {"gpt-6.2-cyber", "gpt-6-cyber"}
Broken(m, field) ==
    /\ Fault # "none"
    /\ \/ (field = "images" /\ m = "gpt-6.2-cyber")
       \/ field # "images"
CyberFixture ==
    [m \in Models |->
     [window |-> IF Broken(m, "window") THEN 272000 ELSE 1050000,
      images |-> IF m = "gpt-6.2-cyber" THEN Broken(m, "images") ELSE TRUE,
      longMults |-> IF Broken(m, "long-mults")
                    THEN [input |-> "1x", output |-> "1x", writes |-> "1x", reads |-> "1x"]
                    ELSE [input |-> "2x", output |-> "1.5x", writes |-> "2x", reads |-> "2x"],
      longTiers |-> IF Broken(m, "long-tier") THEN {"default", "priority"} ELSE {"default"}]]
====
