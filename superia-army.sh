#!/usr/bin/env bash
set -euo pipefail

# Armée de consoles minimale : tmux pour les fenêtres, les CLIs fournisseurs
# pour le travail. Super IA reste la mémoire et la sécurité du projet.

PROJECT_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
SESSION="${SUPERIA_ARMY_SESSION:-superia-army}"
CONFIG="${SUPERIA_ARMY_CONFIG:-$PROJECT_ROOT/.superia/army.conf}"
WORKDIR="${SUPERIA_ARMY_WORKDIR:-$PROJECT_ROOT}"

die() { echo "Erreur : $*" >&2; exit 1; }
need_tmux() { command -v tmux >/dev/null 2>&1 || die "tmux est requis (sudo apt install tmux)"; }

init_config() {
  if [ -f "$CONFIG" ]; then return; fi
  mkdir -p "$(dirname "$CONFIG")"
  cat >"$CONFIG" <<'EOF'
# Configuration lisible de l'armée. Une ligne = un rôle.
# Modifiez les prompts puis relancez : ./superia-army.sh start
CHIEF_PROMPT='Tu es le chef de projet. Découpe la mission, coordonne les travailleurs et vérifie les résultats. Observe et coordonne ; ne modifie pas directement les fichiers.'
CODER_PROMPT='Tu es le développeur principal. Implémente la mission dans ton espace de travail, fais des changements petits et vérifie-les par des tests.'
TESTER_PROMPT='Tu es le testeur en lecture seule. Reproduis le besoin, lance les tests pertinents et rapporte précisément les erreurs et les preuves. Ne modifie aucun fichier.'
REVIEWER_PROMPT='Tu es le reviewer indépendant en lecture seule. Inspecte le travail, cherche les régressions et propose des corrections concrètes. Ne modifie aucun fichier et ne valide pas sans preuve.'
EOF
  chmod 600 "$CONFIG"
  echo "Configuration créée : $CONFIG"
}

load_config() {
  init_config
  # Le fichier est local et volontairement éditable par l'utilisateur.
  # shellcheck disable=SC1090
  . "$CONFIG"
  : "${CHIEF_PROMPT:=Tu es le chef de projet.}"
  : "${CODER_PROMPT:=Tu es le développeur.}"
  : "${TESTER_PROMPT:=Tu es le testeur.}"
  : "${REVIEWER_PROMPT:=Tu es le reviewer.}"
}

cli_or_placeholder() {
  if command -v "$1" >/dev/null 2>&1; then
    command -v "$1"
  else
    echo ""
  fi
}

new_agent_window() {
  local name="$1" cli="$2" prompt="$3" path
  path="$(cli_or_placeholder "$cli")"
  if [ -n "$path" ]; then
    local q_name q_cli q_workdir q_prompt q_path
    printf -v q_name '%q' "$name"
    printf -v q_cli '%q' "$cli"
    printf -v q_workdir '%q' "$WORKDIR"
    printf -v q_prompt '%q' "$prompt"
    printf -v q_path '%q' "$path"
    tmux new-window -t "$SESSION:" -n "$name" -c "$WORKDIR" "$SHELL" -lc \
      "printf '\\n[%s] %s\\nDossier: %s\\nPrompt de rôle: %s\\n\\n' $q_name $q_cli $q_workdir $q_prompt; exec $q_path"
  else
    local q_name q_cli
    printf -v q_name '%q' "$name"
    printf -v q_cli '%q' "$cli"
    tmux new-window -t "$SESSION:" -n "$name" -c "$WORKDIR" "$SHELL" -lc \
      "printf '\\n[%s] CLI absente: %s\\nInstallez-la puis relancez start.\\n' $q_name $q_cli; exec $SHELL"
  fi
}

start() {
  need_tmux
  load_config
  if [ "${1:-}" != "" ]; then WORKDIR="$(CDPATH= cd -- "$1" 2>/dev/null && pwd)" || die "dossier introuvable : $1"; fi
  [ -d "$WORKDIR" ] || die "dossier introuvable : $WORKDIR"
  if tmux has-session -t "$SESSION" 2>/dev/null; then
    echo "Armée déjà active : $SESSION (dossier $WORKDIR)"
    return 0
  fi
  tmux new-session -d -s "$SESSION" -n chief -c "$WORKDIR"
  new_agent_window coder claude "$CODER_PROMPT"
  new_agent_window tester gemini "$TESTER_PROMPT"
  new_agent_window reviewer vibe "$REVIEWER_PROMPT"
  sleep 2
  # Vibe affiche parfois un écran d'accueil avant sa ligne de saisie.
  tmux send-keys -t "$SESSION:reviewer" C-m 2>/dev/null || true
  # Le chef est la première fenêtre et reçoit son prompt après le démarrage du CLI.
  local chief_cli
  chief_cli="$(cli_or_placeholder codex)"
  if [ -n "$chief_cli" ]; then
    tmux send-keys -t "$SESSION:chief" "$chief_cli" C-m
    sleep 1
    tmux send-keys -t "$SESSION:chief" "$CHIEF_PROMPT" C-m
  else
    tmux send-keys -t "$SESSION:chief" "printf 'CLI absente: codex\\n'" C-m
  fi
  echo "Armée démarrée : $SESSION"
  echo "Dossier : $WORKDIR"
  echo "Ouvrir les consoles : ./superia-army.sh attach"
}

status() {
  need_tmux
  if ! tmux has-session -t "$SESSION" 2>/dev/null; then echo "Armée arrêtée : $SESSION"; return 1; fi
  echo "Armée active : $SESSION"
  tmux list-windows -t "$SESSION" -F '  #I  #W  panes=#{window_panes}'
}

task() {
  need_tmux
  [ "$#" -gt 0 ] || die 'usage: task "objectif"'
  tmux has-session -t "$SESSION" 2>/dev/null || die "armée inactive : ./superia-army.sh start"
  local objective="$*"
  local packet role
  local window
  for window in chief coder tester reviewer; do
    case "$window" in
      chief) role="$CHIEF_PROMPT" ;;
      coder) role="$CODER_PROMPT" ;;
      tester) role="$TESTER_PROMPT" ;;
      reviewer) role="$REVIEWER_PROMPT" ;;
    esac
    packet="ROLE : $role | MISSION : $objective | Consigne : travaille uniquement dans le dossier courant, explique les changements et vérifie-les."
    tmux send-keys -t "$SESSION:$window" "$packet" C-m
  done
  echo "Mission envoyée aux 4 consoles. Suivre : ./superia-army.sh attach"
}

case "${1:-help}" in
  init) init_config ;;
  start) shift; start "${1:-}" ;;
  stop) need_tmux; tmux kill-session -t "$SESSION" 2>/dev/null || true; echo "Armée arrêtée : $SESSION" ;;
  status) status ;;
  attach) need_tmux; tmux attach -t "$SESSION" ;;
  task) shift; task "$@" ;;
  prompt) load_config; printf 'chief: %s\ncoder: %s\ntester: %s\nreviewer: %s\n' "$CHIEF_PROMPT" "$CODER_PROMPT" "$TESTER_PROMPT" "$REVIEWER_PROMPT" ;;
  *)
    echo "Usage: $0 {init|start [DOSSIER]|status|attach|task \"MISSION\"|prompt|stop}"
    ;;
esac
