---
'ccpod': minor
---

A team's config repo can now share more than Claude's own files. Put a `ccpod-shared.yml` next to `settings.json` in the repo (or in a local config directory) with any of `plugins`, `services`, `init`, `claudeArgs` and `permissions`, and everyone gets them with the next sync.

- Your `profile.yml` wins, and `ccpod run` prints one line with what the file adds. `ccpod config show --explain`, `config validate`, `doctor` and `profile update` report it too.
- Everything else, such as the image, network, SSH, auth and env, stays in `profile.yml`. Such keys in the file are ignored with a warning.
- Shared sidecars cannot mount host paths, publish only on `127.0.0.1`, and use volumes of their own. Only `--model`, `--effort`, `--fallback-model` and `--verbose` can be shared as `claudeArgs`.
- With `network.policy: restricted`, shared `init` and `plugins` are ignored unless you set `config.allowSharedSetup: true`, because they run before the filter starts. A shared sidecar starts only if its name is in `network.allow`.
- Set `config.shared: false` to ignore the file. If your config repo already has a file of this name, ccpod now reads it.
