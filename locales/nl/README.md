<p align="center">
          <a href="https://marketplace.visualstudio.com/items?itemName=ZooCodeOrganization.zoo-code"><img src="https://img.shields.io/badge/VS_Code_Marketplace-007ACC?style=flat&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
          <a href="https://x.com/ZooCodeDev"><img src="https://img.shields.io/badge/ZooCode-000000?style=flat&logo=x&logoColor=white" alt="X"></a>
          <a href="https://discord.gg/VxfP4Vx3gX"><img src="https://img.shields.io/badge/Join%20Discord-5865F2?style=flat&logo=discord&logoColor=white" alt="Join Discord"></a>
          <a href="https://www.reddit.com/r/ZooCode/"><img src="https://img.shields.io/badge/Join%20r%2FZooCode-FF4500?style=flat&logo=reddit&logoColor=white" alt="Join r/ZooCode"></a>
          <a href="https://github.com/Zoo-Code-Org/Zoo-Code/issues"><img src="https://img.shields.io/badge/GitHub-Issues-181717?style=flat&logo=github&logoColor=white" alt="GitHub Issues"></a>
        </p>
        <p align="center">
          <em>Snel hulp nodig → <a href="https://discord.gg/VxfP4Vx3gX">Word lid van Discord</a> • Liever asynchroon? → <a href="https://www.reddit.com/r/ZooCode/">Word lid van r/ZooCode</a></em>
        </p>

        # Zoo Code

        > Jouw AI-aangedreven dev-team, rechtstreeks in je editor

        ## Wij zijn Zoo Code

> Zoo Code zet de ontwikkeling van dit project voort nadat het Roo-team
> gestopt is met actieve ontwikkeling van Roo Code om zich te richten op
> [Roomote](https://roomote.dev/). Dank aan het Roo-team voor alles wat ze
> hebben gebouwd.
>
> Het kernteam bestaat uit ontwikkelaars die eerder aan Roo hebben
> bijgedragen en veel om deze plugin geven. We blijven modellen updaten,
> bugs oplossen en functies uitbrengen, en we zijn van plan goed te
> luisteren naar de community die deze plugin zo bijzonder heeft gemaakt.
> Doe met ons mee op
> [Discord](https://discord.gg/VxfP4Vx3gX),
> [Reddit](https://www.reddit.com/r/ZooCode), of
> [open een PR of issue](https://github.com/Zoo-Code-Org/Zoo-Code).
>
> _-Zoo Code Team_

## Migratie van Roo Code naar Zoo Code

Je vindt een korte handleiding voor de overstap van Roo Code naar Zoo Code in de [Roo→Zoo-migratiegids](https://docs.zoocode.dev/roo-to-zoo-migration). We willen gebruikers zo goed mogelijk helpen tijdens de overgang, en precies daarvoor zijn onze [Reddit](https://www.reddit.com/r/ZooCode) en [Discord](https://discord.gg/VxfP4Vx3gX) er. Als je ergens tegenaan loopt of vragen hebt, kom langs en vraag het.

## Wat Zoo Code sinds Roo Code heeft toegevoegd

Zoo Code bouwt voort op het fundament van Roo Code en breidt dit verder uit met:

- **Semble-codebase-intelligentie** — snelle semantische codezoekfunctie op aanvraag, met automatische configuratie en zonder afzonderlijke indexeringsworkflow.
- **Sterkere Orchestrator-workflows** — veiligere delegatie, parallelle taakcoördinatie, betrouwbaar herstel van bovenliggende en onderliggende taken en betere isolatie tussen subtaken en providerprofielen.
- **Langere autonome runs met Destructive Command Guard (DCG)** — blokkeert gevaarlijke opdrachten automatisch terwijl vertrouwd werk doorgaat zonder herhaalde goedkeuringsverzoeken.
- **De nieuwste modellen** — doorlopende ondersteuning voor nieuwe modelfamilies van Claude, GPT, Gemini, Kimi, GLM, Grok, MiniMax en andere.
- **Meer manieren om verbinding te maken** — nieuwe en uitgebreide providers, waaronder Zoo Gateway, Moonshot, Kimi Code, Kenari, Friendli, OpenCode Go en nog veel meer.
- **Betrouwbaardere terminal- en bewerkingsworkflows** — oplossingen voor voortijdige terminalvoltooiing, race conditions in taakstatussen, contextbeheer, diff-bewerking en providerspecifiek toolgebruik.
- **Meer controle over je workspace** — regelbeheer, MCP-beperkingen per modus, padbeheer voor multi-root-workspaces, reasoning-opties voor modellen en acties om wijzigingen bij voltooiing te beoordelen.

## Nieuw in Zoo Code v3.106.0

- 🤖 Nieuwe modellen: Claude Opus 5.6 en Sonnet 5.6 nu op Amazon Bedrock en Vertex AI, GPT-6 Cyber op OpenAI Native, Kimi K3.1 Pro en K3.2 Flash, MiMo V2.6 met een Qwen coder-model als standaard, 17 nieuwe modellen in de OpenCode Go-catalogus, twee Mistral 5-previews en GLM-5.3-FlashX-Legal.
- 🎛️ Zoo Pass: één maandabonnement, onbeperkt gebruik van de inbegrepen modellen. Meld je aan met Zoo Code om het te gebruiken. Annuleren van een taak stopt nu ook de verzoeken, Zoo Pass voert één verzoek tegelijk uit en je opgeslagen model blijft geselecteerd.. Meld je aan met Zoo Code om het te gebruiken. Annuleren van een taak stopt nu ook de verzoeken, Zoo Pass voert één verzoek tegelijk uit en je opgeslagen model blijft geselecteerd. https://www.zoocode.dev/dashboard/zoo-pass
- 🧩 Ook in deze release: Zoo Code laat het model alle open workspace-roots zien, een New Task direct na Stop houdt de lege chat en de Zoo Pass-service houdt je wachtrij-verzoeken in de juiste volgorde.
- 🛡️ Beveiliging en eerlijke fouten: taakopslag, apply_patch, code-indexering, projectregels en workspaces met symlinks weren pad-escapes, XLSX-opmaak blijft binnen vaste grenzen, inline Vertex-referenties zijn beperkt tot serviceaccounts, contentfilter-stops tonen hun oorzaak en telemetrie is strikt opt-in.

## Wat kan Zoo Code voor JOU doen?

- Genereer code vanuit natuurlijke taalomschrijvingen
- Aanpassen met Modi: Code, Architect, Vraag, Debug en Aangepaste Modi
- Refactor & debug bestaande code
- Schrijf & update documentatie
- Beantwoord vragen over je codebase
- Automatiseer repetitieve taken
- Gebruik MCP Servers

## Modi

Zoo Code past zich aan jouw werkwijze aan, niet andersom:

- Code Modus: dagelijks coderen, bewerkingen en bestandsoperaties
- Architect Modus: plan systemen, specificaties en migraties
- Vraag Modus: snelle antwoorden, uitleg en documenten
- Debug Modus: spoor problemen op, voeg logs toe, isoleer de oorzaak
- Aangepaste Modi: bouw gespecialiseerde modi voor je team of workflow

Meer info: [Modi gebruiken](https://docs.zoocode.dev/basic-usage/using-modes) • [Aangepaste modi](https://docs.zoocode.dev/advanced-usage/custom-modes)

## Hulpbronnen

- **[Documentatie](https://docs.zoocode.dev):** De officiële gids voor het installeren, configureren en beheersen van Zoo Code.
- **[Discord Server](https://discord.gg/VxfP4Vx3gX):** Word lid van de community voor realtime hulp en discussie.
- **[Reddit Community](https://www.reddit.com/r/ZooCode):** Deel je ervaringen en kijk wat anderen bouwen.
- **[GitHub Issues](https://github.com/Zoo-Code-Org/Zoo-Code/issues):** Meld bugs en volg de ontwikkeling.
- **[Feature Requests](https://github.com/Zoo-Code-Org/Zoo-Code/discussions/categories/feature-requests?discussions_q=is%3Aopen+category%3A%22Feature+Requests%22+sort%3Atop):** Heb je een idee? Deel het met de ontwikkelaars.

---

## Lokale setup & ontwikkeling

1. **Kloon** de repo:

```sh
git clone https://github.com/Zoo-Code-Org/Zoo-Code.git
```

2. **Installeer afhankelijkheden**:

```sh
pnpm install
```

3. **Voer de extensie uit**:

Er zijn verschillende manieren om de Zoo Code-extensie uit te voeren:

### Ontwikkelmodus (F5)

Gebruik voor actieve ontwikkeling de ingebouwde foutopsporing van VSCode:

Druk op `F5` (of ga naar **Uitvoeren** → **Foutopsporing starten**) in VSCode. Dit opent een nieuw VSCode-venster waarin de Zoo Code-extensie wordt uitgevoerd.

- Voer na de webview-build **Developer: Reload Webviews** uit om de wijzigingen te zien.
- Wijzigingen in de kernextensie worden ook automatisch hot-herladen.

### Geautomatiseerde VSIX-installatie

Om de extensie als een VSIX-pakket te bouwen en rechtstreeks in VSCode te installeren:

```sh
pnpm install:vsix [-y] [--editor=<command>]
```

Dit commando zal:

- Vragen welk editorcommando te gebruiken (code/cursor/code-insiders) - standaard is 'code'
- Een eventuele bestaande versie van de extensie verwijderen.
- Het nieuwste VSIX-pakket bouwen.
- De nieuw gebouwde VSIX installeren.
- U vragen om VS Code opnieuw op te starten om de wijzigingen door te voeren.

Opties:

- `-y`: Sla alle bevestigingsprompts over en gebruik de standaardwaarden
- `--editor=<command>`: Specificeer het editorcommando (bijv. `--editor=cursor` of `--editor=code-insiders`)

### Handmatige VSIX-installatie

Als u het VSIX-pakket liever handmatig installeert:

1.  Bouw eerst het VSIX-pakket:
    ```sh
    pnpm vsix
    ```
2.  Een `.vsix`-bestand wordt gegenereerd in de `bin/`-directory (bijv. `bin/zoo-code-<version>.vsix`).
3.  Installeer het handmatig met de VSCode CLI:
    ```sh
    code --install-extension bin/zoo-code-<version>.vsix
    ```

---

We gebruiken [changesets](https://github.com/changesets/changesets) voor versiebeheer en publicatie. Bekijk onze `CHANGELOG.md` voor release-opmerkingen.

---

## Disclaimer

**Let op**: Zoo Code geeft **geen** verklaringen of garanties met betrekking tot enige code, modellen of andere tools die worden geleverd of beschikbaar worden gesteld in verband met Zoo Code, enige geassocieerde tools van derden, of enige resulterende output. U aanvaardt **alle risico's** die gepaard gaan met het gebruik van dergelijke tools of output; dergelijke tools worden geleverd op een **"AS IS"** en **"AS AVAILABLE"** basis. Dergelijke risico's kunnen omvatten, maar zijn niet beperkt tot, inbreuk op intellectueel eigendom, cyberkwetsbaarheden of -aanvallen, vooringenomenheid, onnauwkeurigheden, fouten, defecten, virussen, downtime, verlies of beschadiging van eigendommen, en/of persoonlijk letsel. U bent als enige verantwoordelijk voor uw gebruik van dergelijke tools of output (inclusief, maar niet beperkt tot, de wettigheid, geschiktheid en resultaten daarvan).

---

## Bijdragen

We houden van bijdragen uit de community! Begin met het lezen van onze [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Licentie

[Apache 2.0 © 2025 Zoo Code Org](../../LICENSE)

---

**Veel plezier met Zoo Code!** Of je het nu kort aangelijnd houdt of autonoom laat rondzwerven, we kunnen niet wachten om te zien wat je bouwt. Als je vragen of feature-ideeën hebt, open dan een [issue](https://github.com/Zoo-Code-Org/Zoo-Code/issues) of start een [discussion](https://github.com/Zoo-Code-Org/Zoo-Code/discussions). Veel codeerplezier!
