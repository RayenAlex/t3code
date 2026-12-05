#!/usr/bin/env bash
set -euo pipefail

trusted_ref=$(git rev-parse --verify "${1:?trusted policy ref required}^{commit}")
candidate_ref=$(git rev-parse --verify "${2:?candidate ref required}^{commit}")

policy_paths=(
  .github/workflows/fork-hygiene.yml
  ':(glob)vite.config.*'
  ':(glob)vitest.config.*'
  ':(glob)**/.oxlintrc*'
  ':(glob)**/.oxlintignore'
  ':(glob)**/.eslintignore'
  ':(glob)**/.gitattributes'
  ':(glob)**/.gitignore'
  ':(glob)**/package.json'
  ':(glob)**/.npmrc'
  ':(glob)**/*pnpmfile.*'
  pnpm-lock.yaml
  pnpm-workspace.yaml
  patches/
  vite-plus-plugins/
  oxlint-plugin-t3code/
  infra/task-cache/
  .task-cache.json
  packages/shared/src/HostProcess.ts
  packages/shared/src/testing/
  scripts/lib/
  scripts/check-fork-hygiene.ts
  scripts/check-fork-hygiene.test.ts
  scripts/fork-hygiene-core.ts
  scripts/fork-hygiene-policy.sh
  scripts/fork-release-windows.sh
  scripts/fork-release-windows.test.py
)
if ! git diff --quiet --no-ext-diff --no-textconv --ignore-submodules=none \
  "$trusted_ref" "$candidate_ref" -- "${policy_paths[@]}"; then
  printf '%s\n' '::error::Fork hygiene policy inputs differ from the trusted ref. Register the reviewed commit as FORK_HYGIENE_APPROVED_POLICY_SHA.' >&2
  git diff --name-only --no-ext-diff --no-textconv --ignore-submodules=none \
    "$trusted_ref" "$candidate_ref" -- "${policy_paths[@]}" >&2
  exit 1
fi
