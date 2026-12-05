# Armée de consoles

Le mode MVP est volontairement direct : `tmux` ouvre quatre consoles réelles, et chaque console utilise le CLI installé chez son fournisseur.

```bash
./superia-army.sh init
./superia-army.sh start /chemin/du/projet
./superia-army.sh attach
```

Rôles actuels :

- `chief` : Codex, coordination et découpage ;
- `coder` : Claude Code, implémentation ;
- `tester` : Gemini CLI, vérification ;
- `reviewer` : Mistral Vibe, revue indépendante.

Envoyer une mission aux quatre consoles :

```bash
./superia-army.sh task "Ajouter une page de réglages et tester le formulaire"
```

La configuration des prompts est dans `.superia/army.conf` (permissions privées). Modifier ce fichier puis relancer `start` pour appliquer les rôles. `status`, `prompt` et `stop` permettent de contrôler l'ensemble rapidement.

Cette couche ne fusionne pas automatiquement du code et ne contourne pas les permissions des CLIs. Pour une mission sensible, utiliser ensuite le pipeline contrôlé de Super IA (`task`, worktree, validation et revue).

## Idées mises en réserve

On garde pour plus tard : affectation automatique par compétence, reprise d'une mission interrompue, panneau web de configuration, adaptateurs Claude/Gemini dans le pipeline contrôlé, et comparaison des rapports. n8n, un orchestrateur distant et une flotte Docker ne font pas partie du MVP.
