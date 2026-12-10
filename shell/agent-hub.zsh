# Agent Hub — Zsh integration
# Source this file from ~/.zshrc:
#   source "/path/to/agent-hub/shell/agent-hub.zsh"

_agent_hub_dir="${${(%):-%x}:A:h:h}"
_agent_hub_node="${AGENT_HUB_NODE:-$(command -v node)}"

_agent_can_tmux() {
  local provider=$1; shift
  [[ -n $AGENT_TMUX_INNER || ! -t 0 || ! -t 1 ]] && return 1
  local first=${1:-}
  local arg
  case $provider in
    claude)
      for arg in "$@"; do
        case $arg in -p|--print|-h|--help|-v|--version) return 1 ;; esac
      done
      case $first in mcp|config|doctor|update|install|auth|plugin|setup-token|migrate-installer|agents|help) return 1 ;; esac
      ;;
    codex)
      for arg in "$@"; do
        case $arg in -h|--help|-V|--version) return 1 ;; esac
      done
      case $first in agents|exec|e|review|login|logout|mcp|mcp-server|plugin|app-server|remote-control|app|completion|update|doctor|sandbox|debug|apply|a|queue|archive|delete|migrate-rollouts|migrate-nfs-db|cloud|features|help) return 1 ;; esac
      ;;
    agy)
      for arg in "$@"; do
        case $arg in -p|--print|--prompt|-h|--help|-v|--version) return 1 ;; esac
      done
      case $first in acp|agent|agents|changelog|conversations|help|install|mcp|mic-serve|models|plugin|plugins|remote-control|update|usage) return 1 ;; esac
      ;;
    *) return 1 ;;
  esac
  return 0
}

# Keep any wrapper the user defined before sourcing this file (e.g. a proxy)
for _agent_hub_cli in claude codex agy; do
  if (( $+functions[$_agent_hub_cli] )) && (( ! $+functions[_agent_hub_prev_$_agent_hub_cli] )); then
    functions -c $_agent_hub_cli _agent_hub_prev_$_agent_hub_cli
  fi
done
unset _agent_hub_cli

_agent_hub_exec() {
  local cli=$1; shift
  if (( $+functions[_agent_hub_prev_$cli] )); then
    _agent_hub_prev_$cli "$@"
  else
    command $cli "$@"
  fi
}

# Automatically run interactive agent CLIs inside tracked tmux sessions
claude() {
  if _agent_can_tmux claude "$@"; then
    "$_agent_hub_node" "$_agent_hub_dir/bin/agent-tmux.mjs" run claude "$@"
    return $?
  fi
  _agent_hub_exec claude "$@"
}

codex() {
  if _agent_can_tmux codex "$@"; then
    "$_agent_hub_node" "$_agent_hub_dir/bin/agent-tmux.mjs" run codex "$@"
    return $?
  fi
  _agent_hub_exec codex "$@"
}

agy() {
  if _agent_can_tmux agy "$@"; then
    "$_agent_hub_node" "$_agent_hub_dir/bin/agent-tmux.mjs" run agy "$@"
    return $?
  fi
  _agent_hub_exec agy "$@"
}

# Interactive cockpit & quick launchers
unalias a c cr x xr z zr 2>/dev/null
a() { "$_agent_hub_node" "$_agent_hub_dir/bin/agents.mjs" "$@"; }

c() {
  if _agent_can_tmux claude "$@"; then
    a c "$@"
  else
    claude "$@"
  fi
}

x() {
  if _agent_can_tmux codex "$@"; then
    a x "$@"
  else
    codex "$@"
  fi
}

z() {
  if _agent_can_tmux agy "$@"; then
    a z "$@"
  else
    agy "$@"
  fi
}

cr() { a cr "$@"; }
xr() { a xr "$@"; }
zr() { a zr "$@"; }
