#!/usr/bin/env bash
# Records the terminal demo of the website in a throwaway project and ccpod home.
#
#   website/scripts/record-demo.sh my-demo.cast            you type, with your Claude login
#   website/scripts/record-demo.sh --api-key my-demo.cast  you type, with your ANTHROPIC_API_KEY
#   website/scripts/record-demo.sh --auto my-demo.cast     types itself, no login, no answer from Claude
#
# Needs bun, docker and asciinema (macOS: brew install asciinema). Uses the
# installed ccpod, or the one in CCPOD_BIN.
set -euo pipefail

scripts=$(cd "$(dirname "$0")" && pwd)
cols=100
rows=28
image=ghcr.io/yorch/ccpod:latest

fail() {
  echo "record-demo: $*" >&2
  exit 1
}

auto=
api_key=
case ${1:-} in
  --auto) auto=1 && shift ;;
  --api-key)
    api_key=${ANTHROPIC_API_KEY:-}
    [ -n "$api_key" ] || fail "ANTHROPIC_API_KEY is not set"
    shift
    ;;
esac
[ $# -eq 1 ] || fail "usage: record-demo.sh [--auto | --api-key] <file.cast>"
case $1 in
  -*) fail "unknown option $1" ;;
  /*) out=$1 ;;
  *) out=$PWD/$1 ;;
esac
[ ! -e "$out" ] || fail "$out exists already; choose another name"

ccpod=${CCPOD_BIN:-$(command -v ccpod || true)}
[ -x "$ccpod" ] || fail "ccpod is not installed; set CCPOD_BIN to its path"
for tool in bun docker asciinema git; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done

# The names of these variables would appear in the wizard, and an API key would
# be used in place of the login.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN
if [ -n "$auto" ]; then
  # Not a key. Claude only checks it when you send a prompt.
  export ANTHROPIC_API_KEY=sk-ant-demo-not-a-real-key
elif [ -n "$api_key" ]; then
  export ANTHROPIC_API_KEY=$api_key
elif [ "$(uname)" = Darwin ]; then
  security find-generic-password -s 'Claude Code-credentials' >/dev/null 2>&1 ||
    fail "no Claude login in the Keychain; run 'claude' and log in first"
else
  [ -f "$HOME/.claude/.credentials.json" ] ||
    fail "no Claude login in ~/.claude; run 'claude' and log in first"
fi

if [ -z "$auto" ]; then
  [ -t 0 ] && [ -t 1 ] || fail "run this in a terminal"
  if [ "$(stty size)" != "$rows $cols" ]; then
    printf '\033[8;%d;%dt' "$rows" "$cols"
    sleep 1
  fi
  [ "$(stty size)" = "$rows $cols" ] ||
    fail "make this window $cols columns by $rows rows (now: $(stty size | awk '{print $2 " by " $1}')) and start again"
  # A download in the middle of the recording is no fun to watch.
  docker pull "$image"
fi

demo=$(mktemp -d "${DEMO_ROOT:-/tmp}/demo.XXXX")
demo=$(cd "$demo" && pwd -P)
project=$demo/sum-app

cleanup() {
  local ids
  (cd "$project" && "$ccpod" down >/dev/null 2>&1) || true
  ids=$(docker volume ls -q --filter "label=ccpod.workdir=$project" 2>/dev/null) || true
  [ -z "$ids" ] || docker volume rm $ids >/dev/null 2>&1 || true
  rm -rf "$demo"
}
trap cleanup EXIT

# With the real HOME kept, the Keychain and the docker settings still work.
export CCPOD_TEST_DIR=$demo/.ccpod
export GIT_CONFIG_GLOBAL=$demo/gitconfig
export GIT_CONFIG_NOSYSTEM=1
git config --global user.name Demo
git config --global user.email demo@example.com
git config --global init.defaultBranch main

mkdir "$project" "$demo/bin"
ln -s "$ccpod" "$demo/bin/ccpod"
cat >"$project/sum.js" <<'JS'
export function sum(numbers) {
  let total = 0;
  for (let i = 1; i < numbers.length; i++) {
    total += numbers[i];
  }
  return total;
}
JS
cat >"$project/sum.test.js" <<'JS'
import { expect, test } from 'bun:test';
import { sum } from './sum.js';

test('adds all numbers', () => {
  expect(sum([1, 2, 3])).toBe(6);
});
JS
git -C "$project" init -q
git -C "$project" add .
git -C "$project" commit -qm 'Add sum'

# Your own profiles must neither show up in the wizard nor be written to.
"$ccpod" profile list | grep -q '^No profiles found' ||
  fail "this ccpod does not use the throwaway home; stopping to protect your profiles"

# A note about plugins of older versions, which a new user does not get.
mkdir -p "$CCPOD_TEST_DIR/profiles/default"
touch "$CCPOD_TEST_DIR/profiles/default/.ccpod-plugins-notice"

cat >"$demo/bashrc" <<'RC'
PS1='\[\e[1;36m\]\W $\[\e[0m\] '
unset HISTFILE PROMPT_COMMAND
RC
export BASH_SILENCE_DEPRECATION_WARNING=1
export PATH="$demo/bin:$PATH"
cd "$project"
raw=$demo/raw.cast
record=(asciinema rec --quiet --command "bash --noprofile --rcfile $demo/bashrc -i" "$raw")

if [ -n "$auto" ]; then
  # Another home, or the wizard would offer the login of this one.
  HOME=$demo bun "$scripts/demo-driver.mjs" "${record[@]}"
else
  if [ -n "$api_key" ]; then
    login='Except at "Auth method": choose
                         "API key", the one with "detected in env".'
    use_key='
                         Also answer "Yes" to using the API key.'
  else
    login='The first login choice, "Proxy", uses
                         your own login and never shows it.'
    use_key=
  fi
  cat <<TODO

You are about to record. Type this (everything else is recorded too):

  1. ccpod init          then press Enter at every question.
                         $login
  2. ccpod run           At "Trust this folder?" press the down arrow (to
                         "Yes"), then Enter. It is the sample project.$use_key
  3. The test fails. Fix sum.js, then run: bun test
                         Press Enter if Claude asks for permission.
  4. /exit
  5. exit                ends the recording.

Close other things that could pop up. Take your time: pauses are cut.
TODO
  read -r -p "Press Enter to start. " _
  clear
  "${record[@]}"
fi

[ -s "$raw" ] || fail "nothing was recorded"
bun "$scripts/clean-cast.mjs" "$raw" "$out"
