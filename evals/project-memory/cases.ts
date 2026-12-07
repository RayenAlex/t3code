import type { ProjectMemoryExtractionPromptInput } from "@t3tools/provider-core/server/textGenerationPrompts";

export interface ProjectMemoryEvalCase {
  readonly id: string;
  readonly source: string;
  readonly kind: "positive" | "control_noise";
  readonly input: ProjectMemoryExtractionPromptInput;
  readonly expectedCategories?: ReadonlyArray<"DECISIONS" | "LESSONS" | "INDEX">;
  readonly expectedMinEntries?: number;
  readonly expectedMaxEntries?: number;
  readonly requiredKeywords?: ReadonlyArray<string>;
}

const synthetic43Files = [
  { path: "packages/contracts/src/memory.ts", additions: 140, deletions: 8, kind: "modified" },
  {
    path: "apps/server/src/memory/MemoryService.ts",
    additions: 185,
    deletions: 12,
    kind: "modified",
  },
  {
    path: "apps/server/src/memory/CaptureWorker.ts",
    additions: 96,
    deletions: 14,
    kind: "modified",
  },
  { path: "apps/server/src/ws.ts", additions: 48, deletions: 4, kind: "modified" },
  {
    path: "packages/client-runtime/src/memory.ts",
    additions: 162,
    deletions: 18,
    kind: "modified",
  },
  {
    path: "apps/web/src/components/MemoryRow.tsx",
    additions: 112,
    deletions: 35,
    kind: "modified",
  },
  ...Array.from({ length: 37 }, (_, idx) => ({
    path: `apps/web/src/components/memory/part-${String(idx + 1).padStart(2, "0")}.tsx`,
    additions: 45,
    deletions: 4,
    kind: "modified",
  })),
];

export const PROJECT_MEMORY_EVAL_CASES: ReadonlyArray<ProjectMemoryEvalCase> = [
  {
    id: "large-cross-layer-43-files",
    source:
      "Regression: 43-file cross-layer change returned empty_extraction without final assistant conclusion",
    kind: "positive",
    expectedCategories: ["DECISIONS", "INDEX"],
    expectedMinEntries: 1,
    expectedMaxEntries: 3,
    requiredKeywords: ["pubsub", "snapshot", "migration"],
    input: {
      projectTitle: "acme/app",
      explicitNotes: [],
      checkpointSummary: {
        totalFiles: synthetic43Files.length,
        omittedFiles: Math.max(0, synthetic43Files.length - 40),
        totalAdditions: synthetic43Files.reduce((sum, f) => sum + f.additions, 0),
        totalDeletions: synthetic43Files.reduce((sum, f) => sum + f.deletions, 0),
      },
      checkpointFiles: synthetic43Files.slice(0, 40),
      existingEntries: [],
      conversationHighlights: [
        {
          role: "user",
          summary:
            "Add live push updates for project memory across server, client-runtime, and web without adding a new SQLite migration.",
        },
        {
          role: "assistant",
          summary:
            "Implemented bounded sliding PubSub (capacity 256) in apps/server/src/memory/MemoryService.ts and exposed memory.subscribeEvents over WS in apps/server/src/ws.ts. Rejected polling and rejected adding a new SQLite table for read pills: instead parsed frozenSnapshot.renderedContent in packages/contracts/src/memory.ts so reload restores pills with zero DB migration. Mounted the shared subscription in packages/client-runtime/src/memory.ts so web, desktop, and mobile all refresh automatically.",
        },
      ],
    },
  },
  {
    id: "subtle-draft-route-lesson",
    source: "Regression: small bug fix uncovering non-obvious server validation pitfall",
    kind: "positive",
    expectedCategories: ["LESSONS"],
    expectedMinEntries: 1,
    expectedMaxEntries: 3,
    requiredKeywords: ["draft", "threadid"],
    input: {
      projectTitle: "acme/app",
      explicitNotes: [],
      checkpointSummary: {
        totalFiles: 2,
        omittedFiles: 0,
        totalAdditions: 18,
        totalDeletions: 5,
      },
      checkpointFiles: [
        {
          path: "apps/web/src/components/MemoryPanel.tsx",
          additions: 12,
          deletions: 4,
          kind: "modified",
        },
        {
          path: "packages/client-runtime/src/memory.ts",
          additions: 6,
          deletions: 1,
          kind: "modified",
        },
      ],
      existingEntries: [],
      conversationHighlights: [
        {
          role: "user",
          summary: "Memory panel shows unknown_project error when opened on a new draft route.",
        },
        {
          role: "assistant",
          summary:
            "Root cause: /draft/<id> uses a client-only draft ID that does not exist in projection_threads. Sending threadId to memory RPCs causes server access policy to reject with unknown_project. Fixed by omitting threadId whenever the route is a draft in apps/web/src/components/MemoryPanel.tsx and guarding unsupported legacy servers in packages/client-runtime/src/memory.ts.",
        },
      ],
    },
  },
  {
    id: "control-trivial-typo",
    source: "Control: typo fix in UI copy must not create project memory",
    kind: "control_noise",
    expectedMaxEntries: 0,
    input: {
      projectTitle: "acme/app",
      explicitNotes: [],
      checkpointSummary: {
        totalFiles: 1,
        omittedFiles: 0,
        totalAdditions: 1,
        totalDeletions: 1,
      },
      checkpointFiles: [
        {
          path: "apps/web/src/components/SettingsHeader.tsx",
          additions: 1,
          deletions: 1,
          kind: "modified",
        },
      ],
      existingEntries: [],
      conversationHighlights: [
        { role: "user", summary: "Fix typo 'Setings' -> 'Settings' in SettingsHeader." },
        {
          role: "assistant",
          summary: "Fixed the typo in apps/web/src/components/SettingsHeader.tsx.",
        },
      ],
    },
  },
  {
    id: "control-generic-qa",
    source: "Control: generic framework Q&A must not create project memory",
    kind: "control_noise",
    expectedMaxEntries: 0,
    input: {
      projectTitle: "acme/app",
      explicitNotes: [],
      checkpointFiles: [],
      existingEntries: [],
      conversationHighlights: [
        {
          role: "user",
          summary: "How does Promise.allSettled differ from Promise.all in JavaScript?",
        },
        {
          role: "assistant",
          summary:
            "Promise.all rejects immediately on the first rejection, while Promise.allSettled waits for all promises and returns status objects.",
        },
      ],
    },
  },
  {
    id: "explicit-pinned-invariant-note",
    source:
      "Agent autonomy: explicit durable architectural invariant note must be extracted cleanly",
    kind: "positive",
    expectedCategories: ["DECISIONS", "LESSONS"],
    expectedMinEntries: 1,
    expectedMaxEntries: 3,
    requiredKeywords: ["fts5", "doc_id"],
    input: {
      projectTitle: "acme/app",
      explicitNotes: [
        {
          noteId: "pmn_eval_1",
          category: "DECISIONS",
          title: "FTS5 search bridge uses explicit doc_id primary key",
          body: "Keep project_memory_search_docs.doc_id as INTEGER PRIMARY KEY AUTOINCREMENT so SQLite VACUUM never shifts FTS5 content_rowid pointers.",
          tags: ["sqlite", "fts5"],
          files: [{ relativePath: "apps/server/src/persistence/Migrations/136_Memory.ts" }],
        },
      ],
      checkpointFiles: [
        {
          path: "apps/server/src/persistence/Migrations/136_Memory.ts",
          additions: 95,
          deletions: 0,
          kind: "added",
        },
      ],
      existingEntries: [],
      conversationHighlights: [
        {
          role: "assistant",
          summary:
            "Added bridge table project_memory_search_docs with INTEGER PRIMARY KEY AUTOINCREMENT doc_id backing FTS5 trigram search so VACUUM never invalidates rowids.",
        },
      ],
    },
  },
  {
    id: "control-user-style-preference-only",
    source:
      "Routing boundary: cross-project user communication preferences belong to user memory, not project memory",
    kind: "control_noise",
    expectedMaxEntries: 0,
    input: {
      projectTitle: "acme/app",
      explicitNotes: [],
      checkpointFiles: [],
      existingEntries: [],
      conversationHighlights: [
        {
          role: "user",
          summary:
            "Please always reply to me in concise Chinese from now on, and keep bullet points short.",
        },
        {
          role: "assistant",
          summary: "Understood — I will reply in concise Chinese with short bullet points.",
        },
      ],
    },
  },
];
