#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
if [[ -s "$HOME/.nvm/nvm.sh" ]] && ! command -v npm >/dev/null; then
  source "$HOME/.nvm/nvm.sh"
fi
exec npm run repowise:ui
