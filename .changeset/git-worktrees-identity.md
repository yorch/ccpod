---
'ccpod': minor
---

- Git works when the project is a linked worktree or a submodule: ccpod mounts the repository it belongs to, after checking that the repository really lists the project. Turn it off with `git.worktree: false`; profiles with `isolation: true` have it off unless they set it.
- Commits in the container use your global git `user.name` and `user.email`. The repo's own config and `init` commands still win. Turn it off with `git.identity: false`.
- `git gc` in the container no longer drops the host's other worktrees of the project.
- The identity and the `git gc` fix need the image of this release: run `ccpod image pull`.
