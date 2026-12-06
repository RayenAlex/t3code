# Project memory extraction

Checks whether project memory extraction captures durable, non-obvious cross-session engineering knowledge while returning `{"entries": []}` for noise turns (typos, generic Q&A).

```sh
cd evals
pnpm project-memory --model gpt-6-luna --out runs/pm-before
pnpm project-memory --model gpt-6-luna --out runs/pm-after --baseline runs/pm-before/results.json
```

Uses the local Codex login and `extractProjectMemory` from source (`buildProjectMemoryExtractionPrompt` + `normalizeProjectMemoryExtractionOutput`). Each case runs three times by default (`--samples 1` for a quick check, `--case large-cross-layer-43-files` for a single case). Runs use paid model calls through the local subscription (12 calls for the full 4-case × 3-sample suite).
