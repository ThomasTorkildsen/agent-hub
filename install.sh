#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_TARGET="${AGENT_HUB_BIN_DIR:-$HOME/.local/bin}"
INSTALL_TMUX_CONF=1

for arg in "$@"; do
  case "$arg" in
    --no-tmux-conf) INSTALL_TMUX_CONF=0 ;;
    -h|--help)
      echo "Usage: ./install.sh [--no-tmux-conf]"
      exit 0
      ;;
  esac
done

echo "==> Installing Agent Hub from $REPO_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 22.5) is required. Install with: brew install node" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
NODE_MINOR="$(node -p 'Number(process.versions.node.split(".")[1])')"
if (( NODE_MAJOR < 22 || (NODE_MAJOR == 22 && NODE_MINOR < 5) )); then
  echo "Error: Node.js >= 22.5 is required for built-in node:sqlite (found $(node -v))." >&2
  exit 1
fi

if ! command -v tmux >/dev/null 2>&1; then
  echo "Warning: tmux not found. Install with: brew install tmux"
fi

if ! command -v fzf >/dev/null 2>&1; then
  echo "Note: fzf not found. Install with 'brew install fzf' for the interactive 'a' picker."
fi

echo "==> Installing npm dependencies"
(cd "$REPO_DIR" && npm install --no-audit --no-fund)

echo "==> Linking CLI commands into $BIN_TARGET"
mkdir -p "$BIN_TARGET"
chmod +x "$REPO_DIR"/bin/*.mjs "$REPO_DIR"/bin/tailscale

ln -sf "$REPO_DIR/bin/hub.mjs" "$BIN_TARGET/hub"
ln -sf "$REPO_DIR/bin/agents.mjs" "$BIN_TARGET/a"
ln -sf "$REPO_DIR/bin/model-usage.mjs" "$BIN_TARGET/model-usage"

if [[ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]] && ! command -v tailscale >/dev/null 2>&1; then
  ln -sf "$REPO_DIR/bin/tailscale" "$BIN_TARGET/tailscale"
  echo "    Linked Tailscale CLI shim -> $BIN_TARGET/tailscale"
fi

if (( INSTALL_TMUX_CONF == 1 )); then
  if [[ -e "$HOME/.tmux.conf" ]]; then
    echo "==> Existing ~/.tmux.conf found — leaving untouched."
    echo "    To use Agent Hub's config: cp \"$REPO_DIR/tmux.conf\" ~/.tmux.conf"
  else
    cp "$REPO_DIR/tmux.conf" "$HOME/.tmux.conf"
    echo "==> Installed ~/.tmux.conf"
  fi
fi

echo ""
echo "Agent Hub is installed!"
echo ""
echo "Next steps:"
echo "  1. Ensure $BIN_TARGET is in your PATH."
echo "  2. Add this line to ~/.zshrc for automatic tmux wrapping & a/c/x/z shortcuts:"
echo ""
echo "     source \"$REPO_DIR/shell/agent-hub.zsh\""
echo ""
echo "  3. Start the private Tailscale hub and scan the QR code:"
echo ""
echo "     hub start"
echo ""
