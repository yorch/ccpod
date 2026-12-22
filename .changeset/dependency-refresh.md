---
'ccpod': patch
---

Updated all dependencies and toolchains: simple-git 4, @inquirer/prompts 10, chalk 6, zod 4.6, yaml 2.9, TypeScript 7 and Biome 2.6, plus Astro 7 and Starlight 0.43 for the website. The container image now ships Node 26 LTS, Bun 1.5 and uv 0.14. CI and release builds use one Bun version (`.bun-version`), and every GitHub Action is pinned to a commit SHA.
