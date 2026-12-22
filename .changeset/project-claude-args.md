---
"ccpod": minor
---

**Security:** a repo's `.ccpod.yml` can no longer steer Claude around the profile's protections. Before, it could turn off permission prompts, or make Claude send your API key or token to another server.

- **`claudeArgs`**: only `--model`, `--effort`, `--fallback-model` and `--verbose` apply by default. Other flags are ignored with a warning, also restrictive ones such as `--disallowedTools`. If you trust your projects, set `allowProjectClaudeArgs: true` in the profile, or move the flags to the profile.
- **`env`**: variables that configure Claude or the programs it starts (`CLAUDE_*`, `ANTHROPIC_*`, `GIT_*`, `BUN_*`, `XDG_*`, `NPM_CONFIG_*`, `PIP_*`, `UV_*`, `PYTHONPATH`, `PROMPT_COMMAND`, `EDITOR` and similar) are ignored with a warning. If your project sets a private package registry this way, move it to the profile or to a file such as `.npmrc`. Model names, `CLAUDE_CODE_EFFORT_LEVEL`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and the git author and committer still work. Set others in the profile's `env`.
- **`merge: override`** no longer drops the profile's `init` commands or `claudeArgs` unless the profile lets projects set them.

Headless runs still apply a repo's own `.claude/settings.json`, as `claude -p` does. Use `isolation: true` for repos you do not trust.
