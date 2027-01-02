<p align="center">
          <a href="https://marketplace.visualstudio.com/items?itemName=ZooCodeOrganization.zoo-code"><img src="https://img.shields.io/badge/VS_Code_Marketplace-007ACC?style=flat&logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace"></a>
          <a href="https://x.com/ZooCodeDev"><img src="https://img.shields.io/badge/ZooCode-000000?style=flat&logo=x&logoColor=white" alt="X"></a>
          <a href="https://discord.gg/VxfP4Vx3gX"><img src="https://img.shields.io/badge/Join%20Discord-5865F2?style=flat&logo=discord&logoColor=white" alt="Join Discord"></a>
          <a href="https://www.reddit.com/r/ZooCode/"><img src="https://img.shields.io/badge/Join%20r%2FZooCode-FF4500?style=flat&logo=reddit&logoColor=white" alt="Join r/ZooCode"></a>
          <a href="https://github.com/Zoo-Code-Org/Zoo-Code/issues"><img src="https://img.shields.io/badge/GitHub-Issues-181717?style=flat&logo=github&logoColor=white" alt="GitHub Issues"></a>
        </p>
        <p align="center">
          <em>Besoin d'aide rapidement → <a href="https://discord.gg/VxfP4Vx3gX">Rejoins Discord</a> • Tu préfères l'asynchrone ? → <a href="https://www.reddit.com/r/ZooCode/">Rejoins r/ZooCode</a></em>
        </p>

        # Zoo Code

        > Ton équipe de dev propulsée par l'IA, directement dans ton éditeur

        ## Nous sommes Zoo Code

> Zoo Code poursuit le développement de ce projet après que l'équipe Roo a
> arrêté le développement actif de Roo Code pour se concentrer sur
> [Roomote](https://roomote.dev/). Merci à l'équipe Roo pour tout ce qu'elle
> a construit.
>
> L'équipe principale est composée de développeurs qui ont déjà contribué à
> Roo et qui tiennent profondément à cette extension. Nous continuerons à
> mettre à jour les modèles, corriger les bugs et livrer de nouvelles
> fonctionnalités, et nous comptons bien écouter attentivement la communauté
> qui a rendu cette extension si spéciale. Rejoins-nous sur
> [Discord](https://discord.gg/VxfP4Vx3gX),
> [Reddit](https://www.reddit.com/r/ZooCode), ou
> [ouvre une PR ou une issue](https://github.com/Zoo-Code-Org/Zoo-Code).
>
> _-Zoo Code Team_

## Migration de Roo Code vers Zoo Code

Tu peux trouver un guide rapide pour passer de Roo Code à Zoo Code dans le [guide de migration Roo→Zoo](https://docs.zoocode.dev/roo-to-zoo-migration). On veut aider au maximum pendant la transition, et notre [Reddit](https://www.reddit.com/r/ZooCode) et notre [Discord](https://discord.gg/VxfP4Vx3gX) sont là pour ça. Si tu rencontres un problème ou si tu as une question, viens demander.

## Ce que Zoo Code a ajouté depuis Roo Code

Zoo Code s'appuie sur les fondations créées par Roo Code et continue de les enrichir avec :

- **L'intelligence de codebase Semble** — une recherche sémantique de code rapide et à la demande, avec configuration automatique et sans workflow d'indexation distinct.
- **Des workflows Orchestrator plus robustes** — délégation plus sûre, coordination de tâches en parallèle, récupération fiable des tâches parentes et enfants, et meilleure isolation entre les sous-tâches et les profils de provider.
- **Des exécutions autonomes plus longues avec Destructive Command Guard (DCG)** — bloque automatiquement les commandes dangereuses tandis que les opérations fiables se poursuivent sans demandes d'approbation répétées.
- **Les modèles les plus récents** — prise en charge continue des nouvelles familles de modèles Claude, GPT, Gemini, Kimi, GLM, Grok, MiniMax et autres.
- **Davantage de façons de se connecter** — providers nouveaux et étendus, notamment Zoo Gateway, Moonshot, Kimi Code, Kenari, Friendli, OpenCode Go et bien d'autres.
- **Des workflows de terminal et d'édition plus fiables** — correctifs pour les fins prématurées de commandes dans le terminal, les conditions de concurrence liées à l'état des tâches, la gestion du contexte, l'édition de diff et l'utilisation d'outils propres aux providers.
- **Davantage de contrôle sur ton espace de travail** — gestion des règles, restrictions MCP par mode, contrôle des chemins multi-root, options de raisonnement des modèles et actions de vérification des modifications à la fin d'une tâche.

## Nouveautés de Zoo Code v3.106.0

- 🤖 Nouveaux modèles : Claude Opus 5.6 et Sonnet 5.6 désormais sur Amazon Bedrock et Vertex AI, GPT-6 Cyber sur OpenAI Native, Kimi K3.1 Pro et K3.2 Flash, MiMo V2.6 avec un modèle de code Qwen par défaut, 17 nouveaux modèles au catalogue OpenCode Go, deux aperçus Mistral 5 et GLM-5.3-FlashX-Legal.
- 🎛️ Zoo Pass : un forfait mensuel, utilisation illimitée des modèles inclus. Connecte-toi avec Zoo Code pour l'utiliser. Annuler une tâche arrête maintenant ses requêtes, Zoo Pass exécute une requête à la fois et ton modèle enregistré reste sélectionné. https://www.zoocode.dev/dashboard/zoo-pass
- 🧩 Également dans cette version : Zoo Code montre au modèle toutes les racines de workspace ouvertes, une New Task juste après un arrêt conserve le chat vide et le service Zoo Pass garde vos requêtes en file ordonnées.
- 🛡️ Sécurité et erreurs honnêtes : le stockage des tâches, apply_patch, l'indexation de code, les règles de projet et les espaces de travail avec liens symboliques résistent aux échappements de chemins, le formatage XLSX reste dans des limites définies, les identifiants Vertex en ligne sont limités aux comptes de service, les arrêts par filtre de contenu affichent leur cause et la télémétrie requiert strictement ton accord.

## Que peut faire Zoo Code pour VOUS ?

- Générer du code à partir de descriptions en langage naturel
- S'adapter avec les Modes : Code, Architecte, Demande, Débogage et Modes Personnalisés
- Refactoriser & déboguer du code existant
- Rédiger & mettre à jour la documentation
- Répondre aux questions sur votre base de code
- Automatiser les tâches répétitives
- Utiliser les serveurs MCP

## Modes

Zoo Code s'adapte à votre façon de travailler, pas l'inverse :

- Mode Code : codage quotidien, modifications et opérations sur les fichiers
- Mode Architecte : planifier les systèmes, les spécifications et les migrations
- Mode Demande : réponses rapides, explications et documents
- Mode Débogage : tracer les problèmes, ajouter des journaux, isoler les causes profondes
- Modes Personnalisés : créez des modes spécialisés pour votre équipe ou votre flux de travail

En savoir plus : [Utiliser les Modes](https://docs.zoocode.dev/basic-usage/using-modes) • [Modes personnalisés](https://docs.zoocode.dev/advanced-usage/custom-modes)

## Ressources

- **[Documentation](https://docs.zoocode.dev):** Le guide officiel pour installer, configurer et maîtriser Zoo Code.
- **[Serveur Discord](https://discord.gg/VxfP4Vx3gX):** Rejoignez la communauté pour obtenir de l'aide en temps réel et discuter.
- **[Communauté Reddit](https://www.reddit.com/r/ZooCode):** Partagez vos expériences et découvrez ce que les autres construisent.
- **[Problèmes GitHub](https://github.com/Zoo-Code-Org/Zoo-Code/issues):** Signalez des bugs et suivez le développement.
- **[Demandes de fonctionnalités](https://github.com/Zoo-Code-Org/Zoo-Code/discussions/categories/feature-requests?discussions_q=is%3Aopen+category%3A%22Feature+Requests%22+sort%3Atop):** Vous avez une idée ? Partagez-la avec les développeurs.

---

## Configuration et développement local

1. **Clonez** le dépôt :

```sh
git clone https://github.com/Zoo-Code-Org/Zoo-Code.git
```

2. **Installez les dépendances** :

```sh
pnpm install
```

3. **Exécutez l'extension** :

Il existe plusieurs façons d'exécuter l'extension Zoo Code :

### Mode développement (F5)

Pour un développement actif, utilisez le débogage intégré de VSCode :

Appuyez sur `F5` (ou allez dans **Exécuter** → **Démarrer le débogage**) dans VSCode. Cela ouvrira une nouvelle fenêtre VSCode avec l'extension Zoo Code en cours d'exécution.

- Après la compilation de la vue Web, exécutez **Developer: Reload Webviews** pour voir les modifications.
- Les modifications apportées à l'extension principale se rechargeront également à chaud automatiquement.

### Installation automatisée de VSIX

Pour compiler et installer l'extension en tant que package VSIX directement dans VSCode :

```sh
pnpm install:vsix [-y] [--editor=<command>]
```

Cette commande va :

- Demander quelle commande d'éditeur utiliser (code/cursor/code-insiders) - par défaut, 'code'
- Désinstaller toute version existante de l'extension.
- Compiler le dernier package VSIX.
- Installer le VSIX nouvellement compilé.
- Vous inviter à redémarrer VS Code pour que les modifications prennent effet.

Options :

- `-y` : Ignorer toutes les invites de confirmation et utiliser les valeurs par défaut
- `--editor=<command>` : Spécifier la commande de l'éditeur (par exemple, `--editor=cursor` ou `--editor=code-insiders`)

### Installation manuelle de VSIX

Si vous préférez installer le package VSIX manuellement :

1.  D'abord, compilez le package VSIX :
    ```sh
    pnpm vsix
    ```
2.  Un fichier `.vsix` sera généré dans le répertoire `bin/` (par exemple, `bin/zoo-code-<version>.vsix`).
3.  Installez-le manuellement à l'aide de la CLI de VSCode :
    ```sh
    code --install-extension bin/zoo-code-<version>.vsix
    ```

---

Nous utilisons [changesets](https://github.com/changesets/changesets) pour la gestion des versions et la publication. Consultez notre `CHANGELOG.md` pour les notes de version.

---

## Avertissement

**Veuillez noter** que Zoo Code ne fait **aucune** déclaration ou garantie concernant tout code, modèle ou autre outil fourni ou mis à disposition en rapport avec Zoo Code, tout outil tiers associé ou toute sortie en résultant. Vous assumez **tous les risques** associés à l'utilisation de ces outils ou sorties ; ces outils sont fournis **"EN L'ÉTAT"** et **"SELON LA DISPONIBILITÉ"**. Ces risques peuvent inclure, sans s'y limiter, la violation de la propriété intellectuelle, les vulnérabilités ou attaques cybernétiques, les biais, les inexactitudes, les erreurs, les défauts, les virus, les temps d'arrêt, la perte ou l'endommagement de biens et/ou les blessures corporelles. Vous êtes seul responsable de votre utilisation de ces outils ou sorties (y compris, sans s'y limiter, leur légalité, leur pertinence et leurs résultats).

---

## Contribuer

Nous adorons les contributions de la communauté ! Commencez par lire notre [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Licence

[Apache 2.0 © 2025 Zoo Code Org](../../LICENSE)

---

**Profite bien de Zoo Code !** Que tu le gardes en laisse courte ou que tu le laisses se déplacer de façon autonome, on a hâte de voir ce que tu vas construire. Si tu as des questions ou des idées de fonctionnalités, ouvre une [issue](https://github.com/Zoo-Code-Org/Zoo-Code/issues) ou lance une [discussion](https://github.com/Zoo-Code-Org/Zoo-Code/discussions). Bon code !
