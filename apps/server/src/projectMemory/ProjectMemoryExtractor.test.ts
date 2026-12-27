import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsShape,
  type ServerSettingsError,
} from "@t3tools/contracts/settings";
import { DEFAULT_TEXT_GENERATION_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES,
  PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS,
  PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY,
  PROJECT_MEMORY_MAX_SCAN_ROWS,
  PROJECT_MEMORY_MAX_TAGS_PER_ENTRY,
  ProjectMemoryEntryId,
  ProjectMemoryError,
  utf8ByteLength,
} from "@t3tools/contracts/projectMemory";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import { KiroDriver } from "@t3tools/provider-kiro/server";
import { FxDriver } from "@t3tools/provider-fx/server";
import { ZcodeDriver } from "@t3tools/provider-zcode/server";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectMemoryAccessPolicy from "./ProjectMemoryAccessPolicy.ts";
import * as ProjectMemoryExtractor from "./ProjectMemoryExtractor.ts";
import * as ProjectMemoryMarkdown from "./ProjectMemoryMarkdown.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const NOW = "2026-12-02T10:00:00.000Z";
const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const OPENROUTER_GENERATOR = ProviderInstanceId.make("openrouter");
const KIRO_INSTANCE = ProviderInstanceId.make("kiro");

const isProjectMemoryError = Schema.is(ProjectMemoryError);
const isProjectMemoryExtractionError = Schema.is(
  ProjectMemoryExtractor.ProjectMemoryExtractionError,
);
const decodeStringEntries = Schema.decodeUnknownEffect(
  Schema.Struct({ entries: Schema.Array(Schema.String) }),
);

function makeProviderSnapshot(
  instanceId: ProviderInstanceId,
  driver: string,
  overrides?: Partial<ServerProvider>,
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt: NOW,
    models: [
      {
        slug: DEFAULT_TEXT_GENERATION_MODEL,
        name: DEFAULT_TEXT_GENERATION_MODEL,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeFakeProviderInstance(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly snapshot?: Partial<ServerProvider>;
  readonly extractProjectMemory: TextGeneration.TextGeneration["Service"]["extractProjectMemory"];
}): ProviderInstance {
  const snapshot = makeProviderSnapshot(input.instanceId, input.driver, input.snapshot);
  return {
    instanceId: input.instanceId,
    driverKind: ProviderDriverKind.make(input.driver),
    continuationIdentity: {
      driverKind: ProviderDriverKind.make(input.driver),
      continuationKey: input.instanceId,
    },
    displayName: undefined,
    enabled: snapshot.enabled,
    snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateBranchName: () => Effect.die("unused"),
      generateThreadTitle: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      extractProjectMemory: input.extractProjectMemory,
    },
  };
}

/** The same client, reporting the text of each statement as it is tagged. */
function countQueries(
  client: SqlClient.SqlClient,
  onQuery: (text: string) => void,
): SqlClient.SqlClient {
  return new Proxy(client, {
    apply(target, thisArg, args) {
      const strings = args[0];
      if (Array.isArray(strings)) onQuery(strings.join("?"));
      return Reflect.apply(target, thisArg, args as never);
    },
  }) as SqlClient.SqlClient;
}

function makeExtractorHarness(options?: {
  readonly settings?: Partial<ServerSettingsShape>;
  readonly providerInstances?: ReadonlyArray<ProviderInstance>;
  readonly extractProjectMemory?: TextGeneration.TextGeneration["Service"]["extractProjectMemory"];
  readonly useRealTextGenerationLayer?: boolean;
  readonly fetchImpl?: typeof fetch;
  /** Sees the text of every statement, to prove some rows are never read. */
  readonly onSqlQuery?: (text: string) => void;
}) {
  const layerPlatform = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(HostProcess.HomeDirectory, "/tmp"),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-project-memory-extractor-test-",
  }).pipe(Layer.provideMerge(layerPlatform));
  const layerPersistence = SqlitePersistence.layerMemory.pipe(
    Layer.provideMerge(layerServerConfig),
  );
  const onSqlQuery = options?.onSqlQuery;
  const layerPersistenceCounted =
    onSqlQuery === undefined
      ? layerPersistence
      : layerPersistence.pipe(
          Layer.flatMap((built) =>
            Layer.succeedContext(
              Context.add(
                built,
                SqlClient.SqlClient,
                countQueries(Context.get(built, SqlClient.SqlClient), onSqlQuery),
              ),
            ),
          ),
        );
  const layerSettings = ServerSettings.layerTest({
    projectMemoryMode: "auto",
    ...options?.settings,
  }).pipe(Layer.provideMerge(layerServerConfig), Layer.provideMerge(layerPersistenceCounted));

  const layerProjectDeps = Layer.mergeAll(
    Layer.succeed(WorkspacePaths.WorkspacePaths, {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
        Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
    }),
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(layerSettings));

  const registryInstances = options?.providerInstances ?? [];
  const layerRegistry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    listInstances: Effect.succeed(registryInstances),
    getInstance: (id) =>
      Effect.succeed(registryInstances.find((candidate) => candidate.instanceId === id)),
  });

  const layerTextGenerators = TextGenerators.layer.pipe(
    Layer.provide(layerSettings),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

  const layerTextGeneration =
    options?.useRealTextGenerationLayer === true
      ? Layer.effect(TextGeneration.TextGeneration, TextGeneration.make).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerRegistry,
              layerSettings,
              layerTextGenerators,
              ProviderInstallationGate.layer,
              Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
                resolveLink: () => Effect.die("unused"),
              }),
            ),
          ),
        )
      : Layer.mock(TextGeneration.TextGeneration)({
          extractProjectMemory:
            options?.extractProjectMemory ?? (() => Effect.succeed({ entries: [] })),
        });

  const layerMemory = Layer.mergeAll(
    ProjectMemoryAccessPolicy.layer,
    RuntimeLayer.layerEventSink,
    layerRegistry,
    layerTextGeneration,
  ).pipe(Layer.provideMerge(ProjectMemoryService.layer), Layer.provideMerge(layerProjectDeps));

  const baseHarness = ProjectMemoryExtractor.layer.pipe(Layer.provideMerge(layerMemory));
  return options?.fetchImpl
    ? baseHarness.pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, options.fetchImpl)))
    : baseHarness;
}

function seedProjectThreadRun(
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly workspaceRoot?: string;
    readonly providerInstanceId?: ProviderInstanceId | null;
    readonly driver?: string;
    readonly runStatus?: string;
    readonly runOrdinal?: number;
    readonly checkpointFiles?: ReadonlyArray<{
      readonly path: string;
      readonly additions: number;
      readonly deletions: number;
      readonly kind?: string;
    }>;
    readonly threadPayload?: Readonly<Record<string, unknown>>;
  },
) {
  return Effect.gen(function* () {
    const driver = input.driver ?? "codex";
    const instanceId =
      input.providerInstanceId === undefined ? CODEX_INSTANCE : input.providerInstanceId;
    yield* sql`
      INSERT INTO projection_projects (
        project_id,
        title,
        workspace_root,
        default_model_selection_json,
        scripts_json,
        created_at,
        updated_at,
        archived_at,
        deleted_at
      )
      VALUES (
        ${input.projectId},
        'Project Memory Test',
        ${input.workspaceRoot ?? "/tmp/project-memory-repo"},
        NULL,
        '[]',
        ${NOW},
        ${NOW},
        NULL,
        NULL
      )
    `;

    const threadPayload = JSON.stringify({
      id: input.threadId,
      projectId: input.projectId,
      title: "Implement memory extractor",
      defaultProvider: driver,
      runtimeMode: "auto",
      interactionMode: "default",
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      guestShare: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      deletedAt: null,
      ...input.threadPayload,
    });

    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id,
        project_id,
        title,
        default_provider,
        runtime_mode,
        interaction_mode,
        active_provider_thread_id,
        created_at,
        updated_at,
        archived_at,
        deleted_at,
        provider_instance_id,
        payload_json
      )
      VALUES (
        ${input.threadId},
        ${input.projectId},
        'Implement memory extractor',
        ${driver},
        'auto',
        'default',
        NULL,
        ${NOW},
        ${NOW},
        NULL,
        NULL,
        ${instanceId},
        ${threadPayload}
      )
    `;

    const runOrdinal = input.runOrdinal ?? 1;
    const runStatus = input.runStatus ?? "completed";
    const runPayload = JSON.stringify({
      id: input.runId,
      threadId: input.threadId,
      ordinal: runOrdinal,
      providerInstanceId: instanceId,
      status: runStatus,
      checkpointId: input.checkpointFiles ? `cp:${input.runId}` : null,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id,
        thread_id,
        ordinal,
        provider,
        provider_thread_id,
        status,
        requested_at,
        completed_at,
        provider_instance_id,
        payload_json
      )
      VALUES (
        ${input.runId},
        ${input.threadId},
        ${runOrdinal},
        ${driver},
        NULL,
        ${runStatus},
        ${NOW},
        ${runStatus === "completed" ? NOW : null},
        ${instanceId},
        ${runPayload}
      )
    `;

    if (input.checkpointFiles !== undefined) {
      const checkpointPayload = JSON.stringify({
        id: `cp:${input.runId}`,
        threadId: input.threadId,
        scopeId: `scope:${input.threadId}`,
        runId: input.runId,
        nodeId: `node:${input.runId}`,
        parentCheckpointId: null,
        ordinalWithinScope: runOrdinal,
        appRunOrdinal: runOrdinal,
        ref: `refs/t3/checkpoints/${input.runId}`,
        status: "ready",
        files: input.checkpointFiles,
        capturedAt: NOW,
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_checkpoints (
          checkpoint_id,
          thread_id,
          scope_id,
          run_id,
          node_id,
          parent_checkpoint_id,
          ordinal_within_scope,
          app_run_ordinal,
          status,
          captured_at,
          payload_json
        )
        VALUES (
          ${`cp:${input.runId}`},
          ${input.threadId},
          ${`scope:${input.threadId}`},
          ${input.runId},
          ${`node:${input.runId}`},
          NULL,
          ${runOrdinal},
          ${runOrdinal},
          'ready',
          ${NOW},
          ${checkpointPayload}
        )
      `;
    }
  });
}

it.effect(
  "fromRunner implements extractProjectMemory with strict JSON schema and unsupported drivers fail explicitly",
  () =>
    Effect.gen(function* () {
      const seenRequests: Array<{
        readonly operation: string;
        readonly prompt: string;
        readonly schema: unknown;
      }> = [];
      const runnerImpl = TextGenerationOperations.fromRunner("TestRunner", (request) => {
        seenRequests.push({
          operation: request.operation,
          prompt: request.prompt,
          schema: toJsonSchemaObject(request.outputSchema),
        });
        return Effect.succeed({
          entries: [
            {
              category: "DECISIONS" as const,
              title: "Keep extraction out of SQLite transactions",
              body: "Always collect read-only evidence before calling TextGeneration.",
              tags: ["sqlite", "architecture"],
              files: [
                {
                  relativePath: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts",
                  line: 42,
                },
                { relativePath: "apps/server/src/textGeneration/TextGeneration.ts", line: null },
              ],
              supersedesEntryId: "  ",
            },
          ],
        } as never);
      });

      const result = yield* runnerImpl.extractProjectMemory({
        cwd: "/tmp/project",
        projectTitle: "T3 Code",
        explicitNotes: [
          {
            noteId: "pmn_1",
            category: "DECISIONS",
            title: "Use CAS",
            body: "Use CAS on revision and generation.",
          },
        ],
        checkpointFiles: [
          {
            path: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts",
            additions: 120,
            deletions: 5,
            kind: "modified",
          },
        ],
        modelSelection: { instanceId: CODEX_INSTANCE, model: DEFAULT_TEXT_GENERATION_MODEL },
      });

      assert.equal(seenRequests.length, 1);
      assert.equal(seenRequests[0]?.operation, "extractProjectMemory");
      assert.include(seenRequests[0]?.prompt ?? "", "<explicit_notes>");
      assert.include(seenRequests[0]?.prompt ?? "", "<checkpoint_numstat>");
      assert.deepEqual(result.entries, [
        {
          category: "DECISIONS",
          title: "Keep extraction out of SQLite transactions",
          body: "Always collect read-only evidence before calling TextGeneration.",
          tags: ["sqlite", "architecture"],
          files: [
            {
              relativePath: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts",
              line: 42,
            },
            { relativePath: "apps/server/src/textGeneration/TextGeneration.ts" },
          ],
          supersedesEntryId: null,
        },
      ]);

      // Verify Kiro, fx, and ZCode drivers return explicit unsupported errors for extractProjectMemory.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tempStateDir = yield* FileSystem.FileSystem.use((fs) =>
            fs.makeTempDirectoryScoped({ prefix: "t3-memory-driver-test-" }),
          ).pipe(Effect.provide(NodeServices.layer));
          const mockHost = Layer.succeed(ProviderHost.ProviderHost, {
            paths: {
              cwd: tempStateDir,
              baseDir: tempStateDir,
              stateDir: tempStateDir,
              providerStatusCacheDir: tempStateDir,
              attachmentsDir: tempStateDir,
            },
            settings: {
              get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
              changes: Stream.empty,
              subscribe: Effect.succeed(Stream.empty),
            },
            shouldRunBackgroundWork: () => Effect.succeed(false),
            resolveAttachmentPath: () => null,
            credentials: () => Effect.die("credentials unused"),
            compatibility: () => Effect.undefined,
          } satisfies ProviderHost.ProviderHost["Service"]);

          const mockEnv = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            McpProviderSessions.layer,
            Layer.succeed(HostProcess.Environment, {}),
            Layer.succeed(HostProcess.HomeDirectory, tempStateDir),
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
            Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
            Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({
              cached: () => Effect.succeed(null),
            }),
            FetchHttpClient.layer,
            mockHost,
          );

          const verifyUnsupported = <Settings, Env, UsageEnv>(
            driver: ProviderDriver<Settings, Env, UsageEnv>,
            id: string,
            env: Layer.Layer<Exclude<Env, Scope.Scope>>,
          ) =>
            Effect.gen(function* () {
              const instance = yield* driver
                .create({
                  instanceId: ProviderInstanceId.make(id),
                  displayName: id,
                  accentColor: undefined,
                  environment: [],
                  enabled: true,
                  config: driver.defaultConfig(),
                })
                .pipe(Effect.provide(env), Effect.scoped);
              const failure = yield* Effect.flip(
                instance.textGeneration.extractProjectMemory({
                  cwd: tempStateDir,
                  explicitNotes: [],
                  checkpointFiles: [],
                  modelSelection: { instanceId: ProviderInstanceId.make(id), model: "default" },
                }),
              );
              assert.equal(failure.operation, "extractProjectMemory");
              assert.include(failure.detail, "does not provide application text generation");
              assert.deepEqual(
                TextGenerationOperations.classifyProjectMemoryTextGenerationFailure(failure),
                { category: "unsupported", retryable: false },
              );
            });

          yield* verifyUnsupported(KiroDriver, "kiro", mockEnv);
          yield* verifyUnsupported(FxDriver, "fx", mockEnv);
          yield* verifyUnsupported(ZcodeDriver, "zcode", mockEnv);
        }),
      );
    }),
);

it.effect(
  "TextGeneration.extractProjectMemory terminates auth/quota/invalid_output/unsupported immediately and retries transient errors with bounded backoff without cross-instance fallback",
  () =>
    Effect.gen(function* () {
      const schemaError = yield* Effect.flip(
        decodeStringEntries({
          entries: [123],
        }),
      );
      const scenarios: ReadonlyArray<{
        readonly label: string;
        readonly error: TextGenerationError;
        readonly expectedCategory: TextGenerationOperations.ProjectMemoryTextGenerationFailureCategory;
        readonly expectedCalls: number;
      }> = [
        {
          label: "auth 401",
          error: new TextGenerationError({
            operation: "extractProjectMemory",
            detail: "OpenRouter rejected the API key: Unauthorized (401)",
          }),
          expectedCategory: "auth",
          expectedCalls: 1,
        },
        {
          label: "quota 429",
          error: new TextGenerationError({
            operation: "extractProjectMemory",
            detail: "Provider usage limit reached (HTTP 429 quota exceeded).",
          }),
          expectedCategory: "quota",
          expectedCalls: 1,
        },
        {
          label: "invalid schema output",
          error: new TextGenerationError({
            operation: "extractProjectMemory",
            detail: "Codex returned invalid structured output.",
            cause: schemaError,
          }),
          expectedCategory: "invalid_output",
          expectedCalls: 1,
        },
        {
          label: "unsupported provider",
          error: new TextGenerationError({
            operation: "extractProjectMemory",
            detail: "Kiro does not provide application text generation.",
          }),
          expectedCategory: "unsupported",
          expectedCalls: 1,
        },
      ];

      for (const scenario of scenarios) {
        let calls = 0;
        const codex = makeFakeProviderInstance({
          instanceId: CODEX_INSTANCE,
          driver: "codex",
          extractProjectMemory: () =>
            Effect.suspend(() => {
              calls++;
              return Effect.fail(scenario.error);
            }),
        });
        const claudeFallback = makeFakeProviderInstance({
          instanceId: CLAUDE_INSTANCE,
          driver: "claudeAgent",
          extractProjectMemory: () =>
            Effect.die("extractProjectMemory must never fall back across instances"),
        });

        const layer = makeExtractorHarness({
          providerInstances: [codex, claudeFallback],
          useRealTextGenerationLayer: true,
        });

        const failure = yield* Effect.gen(function* () {
          const textGen = yield* TextGeneration.TextGeneration;
          return yield* Effect.flip(
            textGen.extractProjectMemory({
              cwd: "/tmp",
              explicitNotes: [],
              checkpointFiles: [],
              modelSelection: {
                instanceId: CODEX_INSTANCE,
                model: DEFAULT_TEXT_GENERATION_MODEL,
              },
            }),
          );
        }).pipe(Effect.provide(layer));

        assert.equal(calls, scenario.expectedCalls, scenario.label);
        assert.equal(
          TextGenerationOperations.classifyProjectMemoryTextGenerationFailure(failure).category,
          scenario.expectedCategory,
          scenario.label,
        );
      }

      // Transient failures retry with bounded exponential backoff up to max retries (3 total calls).
      let transientAttempts = 0;
      const transientCodex = makeFakeProviderInstance({
        instanceId: CODEX_INSTANCE,
        driver: "codex",
        extractProjectMemory: () =>
          Effect.suspend(() => {
            transientAttempts++;
            if (transientAttempts < 3) {
              return Effect.fail(
                new TextGenerationError({
                  operation: "extractProjectMemory",
                  detail: "Codex CLI request timed out (HTTP 503).",
                }),
              );
            }
            return Effect.succeed({
              entries: [
                {
                  category: "LESSONS",
                  title: "Retry recovered",
                  body: "Transient upstream failure recovered on attempt 3.",
                  tags: ["resilience"],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            });
          }),
      });

      const transientLayer = makeExtractorHarness({
        providerInstances: [transientCodex],
        useRealTextGenerationLayer: true,
      });

      const recovered = yield* Effect.gen(function* () {
        const textGen = yield* TextGeneration.TextGeneration;
        const fiber = yield* Effect.forkChild(
          textGen.extractProjectMemory({
            cwd: "/tmp",
            explicitNotes: [],
            checkpointFiles: [],
            modelSelection: {
              instanceId: CODEX_INSTANCE,
              model: DEFAULT_TEXT_GENERATION_MODEL,
            },
          }),
        );
        yield* TestClock.adjust("10 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(transientLayer));

      assert.equal(transientAttempts, 3);
      assert.equal(recovered.entries[0]?.title, "Retry recovered");

      // Exhausting transient retries caps at 1 + PROJECT_MEMORY_EXTRACTION_MAX_RETRIES calls.
      let exhaustedCalls = 0;
      const alwaysTimeoutCodex = makeFakeProviderInstance({
        instanceId: CODEX_INSTANCE,
        driver: "codex",
        extractProjectMemory: () =>
          Effect.suspend(() => {
            exhaustedCalls++;
            return Effect.fail(
              new TextGenerationError({
                operation: "extractProjectMemory",
                detail: "Network ECONNRESET while calling provider.",
              }),
            );
          }),
      });
      const exhaustedLayer = makeExtractorHarness({
        providerInstances: [alwaysTimeoutCodex],
        useRealTextGenerationLayer: true,
      });

      const exhaustedFailure = yield* Effect.gen(function* () {
        const textGen = yield* TextGeneration.TextGeneration;
        const fiber = yield* Effect.forkChild(
          Effect.flip(
            textGen.extractProjectMemory({
              cwd: "/tmp",
              explicitNotes: [],
              checkpointFiles: [],
              modelSelection: {
                instanceId: CODEX_INSTANCE,
                model: DEFAULT_TEXT_GENERATION_MODEL,
              },
            }),
          ),
        );
        yield* TestClock.adjust("20 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(exhaustedLayer));

      assert.equal(
        exhaustedCalls,
        1 + TextGenerationOperations.PROJECT_MEMORY_EXTRACTION_MAX_RETRIES,
      );
      assert.deepEqual(
        TextGenerationOperations.classifyProjectMemoryTextGenerationFailure(exhaustedFailure),
        { category: "transient", retryable: true },
      );

      // Selecting Kiro when Codex is ready must NOT silently fall back to Codex.
      let codexCalledOnKiro = false;
      const kiroUnsupported = makeFakeProviderInstance({
        instanceId: KIRO_INSTANCE,
        driver: "kiro",
        snapshot: { supportsTextGeneration: false },
        extractProjectMemory: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "extractProjectMemory",
              detail: "Kiro does not provide application text generation.",
            }),
          ),
      });
      const codexSpy = makeFakeProviderInstance({
        instanceId: CODEX_INSTANCE,
        driver: "codex",
        extractProjectMemory: () =>
          Effect.sync(() => {
            codexCalledOnKiro = true;
            return { entries: [] };
          }),
      });
      const noFallbackLayer = makeExtractorHarness({
        providerInstances: [kiroUnsupported, codexSpy],
        useRealTextGenerationLayer: true,
      });
      const kiroFailure = yield* Effect.gen(function* () {
        const textGen = yield* TextGeneration.TextGeneration;
        return yield* Effect.flip(
          textGen.extractProjectMemory({
            cwd: "/tmp",
            explicitNotes: [],
            checkpointFiles: [],
            modelSelection: { instanceId: KIRO_INSTANCE, model: "default" },
          }),
        );
      }).pipe(Effect.provide(noFallbackLayer));

      assert.isFalse(codexCalledOnKiro);
      assert.include(kiroFailure.detail, "does not provide application text generation");
    }),
);

it.effect(
  "enforces strict field whitelist: prioritizes explicit notes & rate-limited numstats while excluding secrets, command args/output, signed URLs, attachments, and MCP payloads",
  () =>
    Effect.gen(function* () {
      const capturedInputs: Array<TextGeneration.ProjectMemoryExtractionInput> = [];
      const layer = makeExtractorHarness({
        extractProjectMemory: (input) =>
          Effect.sync(() => {
            capturedInputs.push(input);
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Prefer explicit notes over noisy diffs",
                  body: "Keep SQLite short and whitelist all extraction evidence.",
                  tags: ["whitelist", "security"],
                  files: [
                    {
                      relativePath: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts",
                      line: 10,
                    },
                  ],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;

        const projectId = ProjectId.make("project:whitelist");
        const threadId = ThreadId.make("thread:whitelist");
        const runId = RunId.make("run:whitelist");

        // 50 checkpoint files -> must be rate-limited to 40, plus reject unsafe paths.
        const checkpointFiles = [
          { path: "/etc/passwd", additions: 999, deletions: 0, kind: "modified" },
          { path: "../escape/secret.ts", additions: 888, deletions: 0, kind: "modified" },
          ...Array.from({ length: 48 }, (_, index) => ({
            path: `src/module-${String(index).padStart(2, "0")}.ts`,
            additions: index + 1,
            deletions: 1,
            kind: "modified",
          })),
        ];

        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          checkpointFiles,
        });

        // Insert hostile turn items in SQLite (`secret_request`, `command_execution`, `dynamic_tool`).
        const hostileTurnItems = [
          {
            id: "ti:secret",
            type: "secret_request",
            label: "OPENAI_API_KEY",
            reason: "SUPER_SECRET_REASON_TOKEN_sk-1234567890abcdef1234",
            secretStatus: "provided",
          },
          {
            id: "ti:cmd",
            type: "command_execution",
            input: "curl -H 'Authorization: Bearer SECRET_CMD_ARG'",
            output: "SECRET_CMD_OUTPUT_VALUE",
            exitCode: 0,
          },
          {
            id: "ti:mcp",
            type: "dynamic_tool",
            toolName: "github_get_issue",
            input: { fullMcpToolInput: "SECRET_MCP_INPUT" },
            output: { fullMcpToolBody: "SECRET_MCP_OUTPUT" },
          },
        ] as const;

        for (const [index, item] of hostileTurnItems.entries()) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id,
              thread_id,
              run_id,
              node_id,
              provider_thread_id,
              provider_turn_id,
              parent_item_id,
              ordinal,
              type,
              status,
              updated_at,
              payload_json
            )
            VALUES (
              ${item.id},
              ${threadId},
              ${runId},
              ${`node:${runId}`},
              NULL,
              NULL,
              NULL,
              ${index + 1},
              ${item.type},
              'completed',
              ${NOW},
              ${JSON.stringify(item)}
            )
          `;
        }

        // Insert a message with an attachment & signed URL & guest context.
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id,
            thread_id,
            run_id,
            node_id,
            role,
            streaming,
            created_at,
            updated_at,
            payload_json
          )
          VALUES (
            'msg:hostile',
            ${threadId},
            ${runId},
            ${`node:${runId}`},
            'user',
            0,
            ${NOW},
            ${NOW},
            ${JSON.stringify({
              id: "msg:hostile",
              threadId,
              runId,
              role: "user",
              text: "See https://files.example.com/report.pdf?X-Amz-Signature=SECRET_SIG_VALUE and /api/assets/1?signature=SIG_123",
              attachments: [
                {
                  id: "att:1",
                  name: "secret-attachment.txt",
                  data: "ATTACHMENT_BODY_MUST_NEVER_LEAK",
                },
              ],
            })}
          )
        `;

        yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Explicit note title",
          body: "Keep extraction whitelisted; strip https://cdn.example.com/asset.png?token=TOP_SECRET_QUERY.",
          tags: ["decision"],
          files: [
            { relativePath: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts", line: 10 },
          ],
        });

        const plan = yield* extractor.extractForRun({
          projectId,
          threadId,
          runId,
          rawTurnItems: hostileTurnItems.map((item) => ({ ...item })),
        });

        assert.equal(plan.status, "extracted");
        assert.equal(plan.evidenceSummary.explicitNoteCount, 1);
        assert.equal(plan.evidenceSummary.checkpointFileCount, 40);
        assert.equal(plan.evidenceSummary.omittedCheckpointFileCount, 8);
        assert.equal(plan.evidenceSummary.conversationHighlightCount, 0);
        assert.equal(plan.evidenceSummary.droppedCounts.secretRequests, 1);
        assert.equal(plan.evidenceSummary.droppedCounts.commandExecutions, 1);
        assert.equal(plan.evidenceSummary.droppedCounts.mcpPayloads, 1);
        // Conversation messages are not even queried unless conversation summary is enabled & authorized.
        assert.equal(plan.evidenceSummary.droppedCounts.attachments, 0);

        assert.lengthOf(capturedInputs, 1);
        const serializedPromptInput = JSON.stringify(capturedInputs[0]);
        assert.notInclude(serializedPromptInput, "SUPER_SECRET_REASON_TOKEN");
        assert.notInclude(serializedPromptInput, "SECRET_CMD_ARG");
        assert.notInclude(serializedPromptInput, "SECRET_CMD_OUTPUT_VALUE");
        assert.notInclude(serializedPromptInput, "SECRET_MCP_INPUT");
        assert.notInclude(serializedPromptInput, "SECRET_MCP_OUTPUT");
        assert.notInclude(serializedPromptInput, "ATTACHMENT_BODY_MUST_NEVER_LEAK");
        assert.notInclude(serializedPromptInput, "SECRET_SIG_VALUE");
        assert.notInclude(serializedPromptInput, "TOP_SECRET_QUERY");
        assert.notInclude(serializedPromptInput, "/etc/passwd");
        assert.notInclude(serializedPromptInput, "../escape/secret.ts");
        assert.include(serializedPromptInput, "[REDACTED_SIGNED_URL]");
        assert.include(serializedPromptInput, "Explicit note title");
        // Highest-churn checkpoint file (module-47 with 48+1=49 lines) must survive rate limit.
        assert.include(serializedPromptInput, "src/module-47.ts");
        // Lowest-churn files (00..07) are deterministically omitted past the 40-file cap.
        assert.notInclude(serializedPromptInput, "src/module-00.ts");

        // Requesting conversation summary without explicit authorization must fail closed.
        const unauthSummaryErr = yield* Effect.flip(
          extractor.extractForRun({
            projectId,
            threadId,
            runId,
            includeConversationSummary: true,
          }),
        );
        assert.isTrue(isProjectMemoryError(unauthSummaryErr));
        if (isProjectMemoryError(unauthSummaryErr)) {
          assert.equal(unauthSummaryErr.denialReason, "unauthorized_route");
        }

        // When conversation summary IS explicitly authorized, attachments remain dropped and signed URLs scrubbed.
        const authSummaryPlan = yield* extractor.extractForRun({
          projectId,
          threadId,
          runId,
          includeConversationSummary: true,
          authorization: { allowConversationSummary: true },
          rawTurnItems: hostileTurnItems.map((item) => ({ ...item })),
        });
        assert.equal(authSummaryPlan.evidenceSummary.conversationHighlightCount, 1);
        assert.equal(authSummaryPlan.evidenceSummary.droppedCounts.attachments, 1);
        assert.isAbove(authSummaryPlan.evidenceSummary.droppedCounts.signedUrls, 0);
        const serializedAuthorizedInput = JSON.stringify(capturedInputs[1]);
        assert.notInclude(serializedAuthorizedInput, "ATTACHMENT_BODY_MUST_NEVER_LEAK");
        assert.notInclude(serializedAuthorizedInput, "SECRET_SIG_VALUE");
        assert.include(serializedAuthorizedInput, "[REDACTED_SIGNED_URL]");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "authorizes target routes strictly by providerInstanceId, blocks cross-account & unauthorized HTTP TextGenerators, and enforces access policy",
  () =>
    Effect.gen(function* () {
      let llmCalls = 0;
      const upstreamFetch = vi.fn<typeof fetch>(async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  entries: [
                    {
                      category: "INDEX",
                      title: "Authorized HTTP generator output",
                      body: "Generated via explicitly authorized HTTP TextGenerator.",
                      tags: ["index"],
                      files: [],
                      supersedesEntryId: null,
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );

      const claudeInstance = makeFakeProviderInstance({
        instanceId: CLAUDE_INSTANCE,
        driver: "claudeAgent",
        extractProjectMemory: () =>
          Effect.sync(() => {
            llmCalls++;
            return { entries: [] };
          }),
      });
      const codexInstance = makeFakeProviderInstance({
        instanceId: CODEX_INSTANCE,
        driver: "codex",
        extractProjectMemory: () =>
          Effect.sync(() => {
            llmCalls++;
            return {
              entries: [
                {
                  category: "DECISIONS",
                  title: "Explicitly authorized cross-instance route",
                  body: "Allowed only when allowedProviderInstanceIds names codex.",
                  tags: ["auth"],
                  files: [],
                  supersedesEntryId: null,
                },
              ],
            };
          }),
      });

      const layer = makeExtractorHarness({
        settings: {
          textGenerationModelSelection: {
            instanceId: CODEX_INSTANCE,
            model: DEFAULT_TEXT_GENERATION_MODEL,
          },
          textGenerators: {
            [OPENROUTER_GENERATOR]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.example/v1",
              apiKey: "test-key",
              enabled: true,
              label: "OpenRouter",
            },
          },
          projectMemoryHttpGrants: {
            [OPENROUTER_GENERATOR]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.example/v1",
              includeConversationSummary: false,
            },
          },
        },
        providerInstances: [claudeInstance, codexInstance],
        useRealTextGenerationLayer: true,
        fetchImpl: upstreamFetch,
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;

        const projectId = ProjectId.make("project:routing");
        const claudeThreadId = ThreadId.make("thread:claude");
        const claudeRunId = RunId.make("run:claude");
        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId: claudeThreadId,
          runId: claudeRunId,
          driver: "claudeAgent",
          providerInstanceId: CLAUDE_INSTANCE,
          checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
        });

        // 1. Default global textGenerationModelSelection points to `codex` while thread ran on `claudeAgent`.
        // Must block silent cross-account routing!
        const crossAccountBlocked = yield* Effect.flip(
          extractor.extractForRun({
            projectId,
            threadId: claudeThreadId,
            runId: claudeRunId,
          }),
        );
        assert.isTrue(isProjectMemoryError(crossAccountBlocked));
        if (isProjectMemoryError(crossAccountBlocked)) {
          assert.equal(crossAccountBlocked.denialReason, "unauthorized_route");
        }
        assert.equal(llmCalls, 0);

        // 2. HTTP TextGenerator must be blocked even if listed in allowedProviderInstanceIds unless allowHttpTextGenerators === true.
        // A model name with a slash must reach the API as written.
        const httpSelection: ModelSelection = {
          instanceId: OPENROUTER_GENERATOR,
          model: "group/memory",
        };
        const httpBlocked = yield* Effect.flip(
          extractor.extractForRun({
            projectId,
            threadId: claudeThreadId,
            runId: claudeRunId,
            modelSelection: httpSelection,
            authorization: {
              allowedProviderInstanceIds: [OPENROUTER_GENERATOR],
              allowHttpTextGenerators: false,
            },
          }),
        );
        assert.isTrue(isProjectMemoryError(httpBlocked));
        if (isProjectMemoryError(httpBlocked)) {
          assert.equal(httpBlocked.denialReason, "unauthorized_route");
        }
        assert.equal(upstreamFetch.mock.calls.length, 0);

        // 3. Explicit authorization for cross-instance `codex` succeeds.
        const crossAuthorized = yield* extractor.extractForRun({
          projectId,
          threadId: claudeThreadId,
          runId: claudeRunId,
          modelSelection: { instanceId: CODEX_INSTANCE, model: DEFAULT_TEXT_GENERATION_MODEL },
          authorization: {
            allowedProviderInstanceIds: [CODEX_INSTANCE],
          },
        });
        assert.equal(crossAuthorized.status, "extracted");
        assert.equal(llmCalls, 1);

        // 4. Explicit authorization for HTTP TextGenerator succeeds when both flags are granted.
        const httpAuthorized = yield* extractor.extractForRun({
          projectId,
          threadId: claudeThreadId,
          runId: claudeRunId,
          modelSelection: httpSelection,
          authorization: {
            allowedProviderInstanceIds: [OPENROUTER_GENERATOR],
            allowHttpTextGenerators: true,
          },
        });
        assert.equal(httpAuthorized.status, "extracted");
        assert.equal(httpAuthorized.drafts[0]?.title, "Authorized HTTP generator output");
        assert.equal(upstreamFetch.mock.calls.length, 1);
        const sent = JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body)) as {
          model: string;
          messages: ReadonlyArray<{ content: string }>;
        };
        assert.equal(sent.model, "group/memory");

        // 5. Guest-shared thread is isolated and blocked by ProjectMemoryAccessPolicy before extraction.
        const guestThreadId = ThreadId.make("thread:guest");
        const guestRunId = RunId.make("run:guest");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
            provider_instance_id, payload_json
          )
          VALUES (
            ${guestThreadId}, ${projectId}, 'Guest thread', 'codex', 'auto', 'default',
            NULL, ${NOW}, ${NOW}, NULL, NULL, ${CODEX_INSTANCE},
            ${JSON.stringify({ id: guestThreadId, projectId, guestShare: { tokenHash: "abc" } })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, provider_instance_id, payload_json
          )
          VALUES (
            ${guestRunId}, ${guestThreadId}, 1, 'codex', NULL, 'completed',
            ${NOW}, ${NOW}, ${CODEX_INSTANCE}, '{}'
          )
        `;

        const guestBlocked = yield* Effect.flip(
          extractor.extractForRun({
            projectId,
            threadId: guestThreadId,
            runId: guestRunId,
            checkpointFiles: [{ path: "src/guest.ts", additions: 1, deletions: 0 }],
          }),
        );
        assert.isTrue(isProjectMemoryError(guestBlocked));
        if (isProjectMemoryError(guestBlocked)) {
          assert.equal(guestBlocked.denialReason, "guest_share");
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "extracts outside SQLite write transactions, trims deterministically to snapshot/entry budgets, and produces drafts accepted by ProjectMemoryService",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:budget");
      const threadId = ThreadId.make("thread:budget");
      const runId = RunId.make("run:budget");
      let concurrentWriteSucceededDuringLlm = false;

      const longTitle = `${"A".repeat(200)}🚀`;
      const longMultibyteBody = `${"中".repeat(1_000)} https://secret.example/file?signature=LEAK_IN_OUTPUT`;
      const oversizedCandidates = Array.from({ length: 8 }, (_, index) => ({
        category: (index % 2 === 0 ? "LESSONS" : "DECISIONS") as "LESSONS" | "DECISIONS",
        title: index === 0 ? longTitle : `Candidate ${index}: ${"B".repeat(120)}`,
        body: index === 0 ? longMultibyteBody : "C".repeat(1_850),
        tags: Array.from({ length: 12 }, (__, tagIdx) => `tag-${tagIdx}-${"t".repeat(50)}`),
        files: [
          { relativePath: "/abs/evil.ts", line: 1 },
          { relativePath: "../traversal.ts", line: 2 },
          ...Array.from({ length: 20 }, (__, fileIdx) => ({
            relativePath: `packages/mod-${fileIdx}/file.ts`,
            line: fileIdx + 1,
          })),
        ],
        supersedesEntryId: index === 0 ? ProjectMemoryEntryId.make("pm_nonexistent_id") : null,
      }));

      let serviceRef: ProjectMemoryService.ProjectMemoryService["Service"] | undefined;

      const layer = makeExtractorHarness({
        extractProjectMemory: () =>
          Effect.gen(function* () {
            // Concurrent SQLite write during LLM execution proves no transaction/write lock is held.
            if (serviceRef !== undefined) {
              const concurrent = yield* serviceRef
                .add({
                  projectId,
                  category: "INDEX",
                  title: "Concurrent write during LLM call",
                  body: "Must commit cleanly without waiting for or blocking LLM extraction.",
                  source: { kind: "manual", projectId },
                })
                .pipe(Effect.orDie);
              concurrentWriteSucceededDuringLlm = concurrent.revision === 1;
            }
            return { entries: oversizedCandidates };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
        serviceRef = memory;

        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          checkpointFiles: [{ path: "packages/mod-0/file.ts", additions: 10, deletions: 2 }],
        });

        const plan = yield* extractor.extractForRun({
          projectId,
          threadId,
          runId,
        });

        assert.isTrue(concurrentWriteSucceededDuringLlm);
        assert.equal(plan.status, "extracted");
        // Snapshot taken before LLM saw revision 0, while concurrent write moved DB to revision 1.
        assert.equal(plan.baseRevision, 0);
        assert.isAbove(plan.drafts.length, 0);
        assert.isAtMost(
          plan.drafts.length,
          ProjectMemoryExtractor.PROJECT_MEMORY_MAX_CANDIDATES_PER_RUN,
        );

        for (const draft of plan.drafts) {
          assert.isAtMost(draft.title.length, PROJECT_MEMORY_MAX_ENTRY_TITLE_CHARS);
          assert.isAtMost(utf8ByteLength(draft.body), PROJECT_MEMORY_MAX_ENTRY_BODY_BYTES);
          assert.isAtMost(draft.tags?.length ?? 0, PROJECT_MEMORY_MAX_TAGS_PER_ENTRY);
          assert.isAtMost(draft.files?.length ?? 0, PROJECT_MEMORY_MAX_RELATED_PATHS_PER_ENTRY);
          assert.notInclude(draft.body, "LEAK_IN_OUTPUT");
          assert.isUndefined(draft.supersedesEntryId);
          for (const file of draft.files ?? []) {
            assert.isFalse(file.relativePath.startsWith("/"));
            assert.isFalse(file.relativePath.includes(".."));
          }
        }

        // Combined rendered snapshot with outer XML wrapper must fit within 12 KiB budget.
        const previewEntries = plan.drafts.map((draft, index) => ({
          id: ProjectMemoryEntryId.make(`pm_check_${index}`),
          projectId,
          category: draft.category,
          title: draft.title,
          body: draft.body,
          tags: draft.tags ?? [],
          files: draft.files ?? [],
          source: { ...draft.source, capturedAt: NOW },
          revision: 2,
          generation: 0,
          createdAt: NOW,
          updatedAt: NOW,
          status: "active" as const,
        }));
        const rendered = ProjectMemoryMarkdown.renderProjectMemorySnapshot({
          projectId,
          revision: 2,
          generation: 0,
          entries: previewEntries,
        });
        assert.isAtMost(utf8ByteLength(rendered), PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES);

        // Stale baseRevision detects the concurrent write via CAS, while current revision commits cleanly.
        const casFailure = yield* Effect.flip(
          memory.addBatch({
            projectId,
            entries: plan.drafts,
            expectedRevision: plan.baseRevision,
            expectedGeneration: plan.baseGeneration,
          }),
        );
        assert.equal(casFailure.code, "revision_conflict");

        const committed = yield* memory.addBatch({
          projectId,
          entries: plan.drafts,
          expectedRevision: 1,
          expectedGeneration: 0,
          receipt: { runId, operation: "capture", threadId },
          consumedNoteIds: plan.consumedNoteIds,
        });
        assert.equal(committed.revision, 2);
        assert.equal(committed.entries.length, plan.drafts.length);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "P2-09: stops batch candidate merging before uncollapsed snapshot size exceeds PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:budget-uncollapsed");
      const threadId = ThreadId.make("thread:budget-uncollapsed");
      const runId = RunId.make("run:budget-uncollapsed");

      // Each candidate uses 1,300 raw `<` chars (<= 2,000B body limit), which XML-escapes to ~5,200B.
      // Two candidates (~10,600B) fit expanded under 12,288B; a third pushes total > 12,288B unless collapsed.
      const xmlBody = "<".repeat(1_300);
      const candidates = [0, 1, 2].map((index) => ({
        category: "DECISIONS" as const,
        title: `XML escaped rule ${index}`,
        body: `${index}:${xmlBody}`,
        tags: [],
        files: [],
        supersedesEntryId: null,
      }));

      const layer = makeExtractorHarness({
        extractProjectMemory: () => Effect.succeed({ entries: candidates }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          checkpointFiles: [{ path: "apps/server/src/app.ts", additions: 5, deletions: 0 }],
        });

        const plan = yield* extractor.extractForRun({ projectId, threadId, runId });
        assert.equal(plan.status, "extracted");
        assert.lengthOf(plan.drafts, 2);

        const layout = ProjectMemoryMarkdown.layoutProjectMemorySnapshot({
          projectId,
          revision: 1,
          generation: 0,
          entries: plan.drafts.map((draft, index) => ({
            id: ProjectMemoryEntryId.make(`pm_uncollapsed_${index}`),
            projectId,
            category: draft.category,
            title: draft.title,
            body: draft.body,
            tags: draft.tags ?? [],
            files: draft.files ?? [],
            source: { ...draft.source, capturedAt: NOW },
            revision: 1,
            generation: 0,
            createdAt: NOW,
            updatedAt: NOW,
            status: "active" as const,
          })),
        });
        assert.equal(layout.collapsedCount, 0);
        assert.isAtMost(layout.outerByteLength, PROJECT_MEMORY_MAX_ACTIVE_SNAPSHOT_BYTES);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "preserves un-persisted explicit notes on empty_extraction, attributes mixed provenance, validates output anchors, scrubs PEM/JWT/DSN, and samples final assistant conclusion on long runs",
  () =>
    Effect.gen(function* () {
      const capturedInputs: Array<TextGeneration.ProjectMemoryExtractionInput> = [];
      let callIndex = 0;
      const layer = makeExtractorHarness({
        extractProjectMemory: (input) =>
          Effect.sync(() => {
            capturedInputs.push(input);
            callIndex++;
            if (callIndex === 1) {
              return { entries: [] };
            }
            if (callIndex === 2) {
              return {
                entries: [
                  {
                    category: "DECISIONS",
                    title: "Keep explicit note provenance on mixed runs",
                    body: "Preserve explicit_note provenance and strip hallucinated paths.",
                    tags: ["provenance"],
                    files: [
                      {
                        relativePath: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts",
                        line: 12,
                      },
                      { relativePath: "secrets/unseen-hallucinated.ts", line: 1 },
                    ],
                    supersedesEntryId: null,
                  },
                  {
                    category: "LESSONS",
                    title: "Checkpoint files only entry stays capture provenance",
                    body: "Derived strictly from code checkpoint and final assistant conclusion.",
                    tags: ["capture"],
                    files: [
                      { relativePath: "packages/contracts/src/projectMemory.ts", line: 40 },
                      { relativePath: "not-in-evidence/invented.ts", line: 5 },
                    ],
                    supersedesEntryId: null,
                  },
                ],
              };
            }
            return { entries: [] };
          }),
      });

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* ProjectMemoryService.ProjectMemoryService;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;

        const projectId = ProjectId.make("project:p0-extractor");
        const threadId = ThreadId.make("thread:p0-extractor");
        const runId = RunId.make("run:p0-extractor");

        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          checkpointFiles: [
            { path: "packages/contracts/src/projectMemory.ts", additions: 42, deletions: 4 },
          ],
        });

        // Seed 30 intermediate assistant messages plus triggering user message and final conclusion.
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = ${JSON.stringify({ userMessageId: "msg:trigger-user" })}
          WHERE run_id = ${runId} AND thread_id = ${threadId}
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          )
          VALUES (
            'msg:trigger-user',
            ${threadId},
            ${runId},
            ${`node:${runId}`},
            'user',
            0,
            '2026-12-02T10:00:01.000Z',
            '2026-12-02T10:00:01.000Z',
            ${JSON.stringify({
              id: "msg:trigger-user",
              role: "user",
              text: "Fix memory extraction using postgres://admin:supersecret@db.internal:5432/app",
            })}
          )
        `;
        for (let i = 0; i < 30; i++) {
          const ts = `2026-12-02T10:01:${String(i).padStart(2, "0")}.000Z`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            )
            VALUES (
              ${`msg:assistant-mid-${i}`},
              ${threadId},
              ${runId},
              ${`node:${runId}`},
              'assistant',
              0,
              ${ts},
              ${ts},
              ${JSON.stringify({ id: `msg:assistant-mid-${i}`, role: "assistant", text: `Progress step ${i}` })}
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          )
          VALUES (
            'msg:assistant-final',
            ${threadId},
            ${runId},
            ${`node:${runId}`},
            'assistant',
            0,
            '2026-12-02T10:05:00.000Z',
            '2026-12-02T10:05:00.000Z',
            ${JSON.stringify({
              id: "msg:assistant-final",
              role: "assistant",
              text: "FINAL_CONCLUSION_SURVIVED with JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk123456 and -----BEGIN RSA PRIVATE KEY-----\nSECRET_PEM_BODY\n-----END RSA PRIVATE KEY-----",
            })}
          )
        `;

        const note = yield* memory.recordNote({
          projectId,
          threadId,
          runId,
          category: "DECISIONS",
          title: "Keep explicit note provenance on mixed runs",
          body: "Must not be silently consumed when extraction returns empty.",
          tags: ["provenance"],
          files: [
            { relativePath: "apps/server/src/projectMemory/ProjectMemoryExtractor.ts", line: 12 },
          ],
        });

        // 1) Empty extraction must NOT mark a non-duplicate explicit note consumed.
        const emptyPlan = yield* extractor.extractForRun({
          projectId,
          threadId,
          runId,
          includeConversationSummary: true,
          authorization: { allowConversationSummary: true },
        });
        assert.equal(emptyPlan.status, "skipped");
        assert.equal(emptyPlan.skipReason, "empty_extraction");
        assert.deepEqual(emptyPlan.consumedNoteIds, []);
        assert.deepEqual(emptyPlan.candidateStats, {
          generatedCount: 0,
          acceptedCount: 0,
          droppedCount: 0,
          duplicateCount: 0,
        });
        const sampledText = JSON.stringify(capturedInputs[0]?.conversationHighlights ?? []);
        assert.include(sampledText, "FINAL_CONCLUSION_SURVIVED");
        assert.notInclude(sampledText, "Progress step 0");
        assert.notInclude(sampledText, "supersecret");
        assert.notInclude(sampledText, "SECRET_PEM_BODY");
        assert.notInclude(sampledText, "eyJhbGciOiJIUzI1NiJ9");

        // 2) Mixed run attributes matched note draft to explicit_note, unmatched to capture, and strips unseen anchors.
        const mixedPlan = yield* extractor.extractForRun({
          projectId,
          threadId,
          runId,
        });
        assert.equal(mixedPlan.status, "extracted");
        assert.deepEqual(mixedPlan.consumedNoteIds, [note.noteId]);
        assert.equal(mixedPlan.candidateStats.generatedCount, 2);
        assert.equal(mixedPlan.candidateStats.acceptedCount, 2);
        assert.equal(mixedPlan.drafts[0]?.source.kind, "explicit_note");
        assert.deepEqual(
          mixedPlan.drafts[0]?.files?.map((file) => file.relativePath),
          ["apps/server/src/projectMemory/ProjectMemoryExtractor.ts"],
        );
        assert.equal(mixedPlan.drafts[1]?.source.kind, "capture");
        assert.deepEqual(
          mixedPlan.drafts[1]?.files?.map((file) => file.relativePath),
          ["packages/contracts/src/projectMemory.ts"],
        );

        // 3) If an active entry already matches an explicit note identically, empty extraction consumes the duplicate note.
        yield* memory.add({
          projectId,
          category: "DECISIONS",
          title: "Keep explicit note provenance on mixed runs",
          body: "Must not be silently consumed when extraction returns empty.",
          source: { kind: "manual", projectId },
        });
        const dupPlan = yield* extractor.extractForRun({
          projectId,
          threadId,
          runId,
        });
        assert.equal(dupPlan.status, "skipped");
        assert.deepEqual(dupPlan.consumedNoteIds, [note.noteId]);
      }).pipe(Effect.provide(layer));
    }),
);

const GATEWAY = ProviderInstanceId.make("team-gateway");
const GATEWAY_ROUTE = {
  kind: "openaiCompatible" as const,
  baseUrl: "https://gateway.example/team-a/v1",
};
const GATEWAY_KEY = "gateway-secret-key-9c1f";
const gatewayGrant = (overrides: object = {}) => ({
  kind: "openaiCompatible" as const,
  baseUrl: "https://gateway.example/team-a/v1",
  includeConversationSummary: false,
  ...overrides,
});
const candidate = (title: string) => ({
  category: "LESSONS" as const,
  title,
  body: `What was learned about ${title}.`,
  tags: [],
  files: [],
  supersedesEntryId: null,
});
const apiReply = (payload: unknown, status = 200) =>
  Response.json(
    status === 200
      ? { choices: [{ message: { content: JSON.stringify(payload) } }] }
      : { error: { message: String(payload) } },
    { status },
  );
const seedMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly id: string;
    readonly role: "user" | "assistant";
    readonly text: string;
  },
) => sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    )
    VALUES (
      ${input.id}, ${input.threadId}, ${input.runId}, ${`node:${input.runId}`}, ${input.role}, 0,
      ${NOW}, ${NOW}, ${JSON.stringify({ id: input.id, role: input.role, text: input.text })}
    )
  `;

const gatewayHarness = (options: {
  readonly grants?: Record<ProviderInstanceId, ReturnType<typeof gatewayGrant>>;
  readonly enabled?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly asDefault?: boolean;
}) =>
  makeExtractorHarness({
    settings: {
      textGenerators: {
        [GATEWAY]: { ...GATEWAY_ROUTE, apiKey: GATEWAY_KEY, enabled: options.enabled ?? true },
      },
      ...(options.grants === undefined ? {} : { projectMemoryHttpGrants: options.grants }),
      ...(options.asDefault
        ? {
            textGenerationModelSelection: { instanceId: GATEWAY, model: "group/memory" },
          }
        : {}),
    },
    useRealTextGenerationLayer: true,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

const HTTP_AUTHORIZATION = {
  allowedProviderInstanceIds: [GATEWAY],
  allowHttpTextGenerators: true,
};

it.effect("refuses an HTTP text generator without a matching grant, and sends nothing", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:http-grant");
    const threadId = ThreadId.make("thread:http-grant");
    const runId = RunId.make("run:http-grant");
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly grants?: Record<ProviderInstanceId, ReturnType<typeof gatewayGrant>>;
      readonly enabled?: boolean;
    }> = [
      { name: "no grant" },
      {
        name: "a grant for another path",
        grants: { [GATEWAY]: gatewayGrant({ baseUrl: "https://gateway.example/team-b/v1" }) },
      },
      {
        name: "a grant for another kind",
        grants: { [GATEWAY]: gatewayGrant({ kind: "anthropic" }) },
      },
      {
        name: "a grant for another generator",
        grants: { [ProviderInstanceId.make("other-gateway")]: gatewayGrant() },
      },
      { name: "a turned-off generator", grants: { [GATEWAY]: gatewayGrant() }, enabled: false },
    ];
    for (const scenario of scenarios) {
      let requests = 0;
      const layer = gatewayHarness({
        ...scenario,
        asDefault: true,
        fetchImpl: async () => {
          requests++;
          return apiReply({ entries: [candidate("never kept")] });
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          providerInstanceId: CODEX_INSTANCE,
          checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
        });
        for (const authorization of [HTTP_AUTHORIZATION, undefined]) {
          const denied = yield* Effect.flip(
            extractor.extractForRun({
              projectId,
              threadId,
              runId,
              // The worker pins the selection it authorized; an unpinned read resolves a
              // turned-off generator to some agent instead.
              modelSelection: { instanceId: GATEWAY, model: "group/memory" },
              ...(authorization === undefined ? {} : { authorization }),
            }),
          );
          assert.isTrue(isProjectMemoryError(denied), scenario.name);
          if (isProjectMemoryError(denied)) {
            assert.equal(denied.denialReason, "unauthorized_route", scenario.name);
          }
        }
        assert.equal(requests, 0, scenario.name);
      }).pipe(Effect.provide(layer));
    }
  }),
);

it.effect("sends the conversation to an HTTP text generator only when its grant asks for it", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:http-summary");
    const threadId = ThreadId.make("thread:http-summary");
    const runId = RunId.make("run:http-summary");
    const CANARY = "CANARY-7f3a the signing key was rotated before the deploy";
    const scenarios = [
      { granted: false, asked: true, sends: false, refused: true },
      { granted: true, asked: false, sends: false, refused: false },
      { granted: true, asked: true, sends: true, refused: false },
    ] as const;
    for (const scenario of scenarios) {
      const prompts: string[] = [];
      const layer = gatewayHarness({
        grants: { [GATEWAY]: gatewayGrant({ includeConversationSummary: scenario.granted }) },
        fetchImpl: async (_url, init) => {
          prompts.push(JSON.parse(String(init?.body)).messages[0].content);
          return apiReply({ entries: [candidate("kept")] });
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          providerInstanceId: CODEX_INSTANCE,
          checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
        });
        yield* seedMessage(sql, {
          threadId,
          runId,
          id: `msg:${runId}`,
          role: "assistant",
          text: `Shipped after rotating credentials. ${CANARY}`,
        });
        const outcome = yield* extractor
          .extractForRun({
            projectId,
            threadId,
            runId,
            modelSelection: { instanceId: GATEWAY, model: "group/memory" },
            authorization: {
              ...HTTP_AUTHORIZATION,
              ...(scenario.asked
                ? {
                    allowConversationSummary: true,
                    allowedConversationSummaryInstanceIds: [GATEWAY],
                  }
                : {}),
            },
            ...(scenario.asked ? { includeConversationSummary: true } : {}),
          })
          .pipe(Effect.result);
        if (scenario.refused) {
          assert.isTrue(Result.isFailure(outcome));
          const failure = Result.isFailure(outcome) ? outcome.failure : null;
          assert.isTrue(isProjectMemoryError(failure));
          if (isProjectMemoryError(failure)) {
            assert.equal(failure.denialReason, "unauthorized_route");
          }
          assert.lengthOf(prompts, 0);
          return;
        }
        assert.isTrue(Result.isSuccess(outcome));
        assert.lengthOf(prompts, 1);
        assert.equal(prompts[0]?.includes("</conversation_highlights>"), scenario.sends);
        assert.equal(prompts[0]?.includes(CANARY), scenario.sends);
      }).pipe(Effect.provide(layer));
    }
  }),
);

it.live(
  "reports an HTTP generator's failures without its key, and keeps nothing from an empty reply",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:http-failures");
      const threadId = ThreadId.make("thread:http-failures");
      const runId = RunId.make("run:http-failures");
      // A reply with the wrong structure gets one correction; a terminal failure is not re-queued.
      const scenarios: ReadonlyArray<{
        readonly name: string;
        readonly reply: () => Response;
        readonly category?: TextGenerationOperations.ProjectMemoryTextGenerationFailureCategory;
        readonly empty?: boolean;
        readonly sends: number;
      }> = [
        { name: "empty entries", reply: () => apiReply({ entries: [] }), empty: true, sends: 1 },
        { name: "empty object", reply: () => apiReply({}), category: "invalid_output", sends: 2 },
        {
          name: "missing fields",
          reply: () => apiReply({ entries: [{ category: "LESSONS" }] }),
          category: "invalid_output",
          sends: 2,
        },
        {
          name: "not JSON",
          reply: () => apiReply("Sure! Here is what I think:"),
          category: "invalid_output",
          sends: 2,
        },
        {
          name: "401 echoing the key",
          reply: () => apiReply(`Incorrect API key provided: ${GATEWAY_KEY}`, 401),
          category: "auth",
          sends: 1,
        },
        {
          name: "429",
          reply: () => apiReply("Rate limit reached", 429),
          category: "quota",
          sends: 1,
        },
        {
          name: "500 echoing the key",
          reply: () => apiReply(`upstream rejected ${GATEWAY_KEY}`, 500),
          category: "transient",
          sends: 3,
        },
      ];
      for (const scenario of scenarios) {
        let requests = 0;
        const layer = gatewayHarness({
          grants: { [GATEWAY]: gatewayGrant() },
          fetchImpl: async () => {
            requests++;
            return scenario.reply();
          },
        });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
          yield* seedProjectThreadRun(sql, {
            projectId,
            threadId,
            runId,
            providerInstanceId: CODEX_INSTANCE,
            checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
          });
          const outcome = yield* extractor
            .extractForRun({
              projectId,
              threadId,
              runId,
              modelSelection: { instanceId: GATEWAY, model: "group/memory" },
              authorization: HTTP_AUTHORIZATION,
            })
            .pipe(Effect.result);
          assert.equal(requests, scenario.sends, scenario.name);
          if (scenario.empty) {
            assert.isTrue(Result.isSuccess(outcome));
            const plan = Result.isSuccess(outcome) ? outcome.success : null;
            assert.equal(plan?.status, "skipped");
            assert.equal(plan?.skipReason, "empty_extraction");
            return;
          }
          assert.isTrue(Result.isFailure(outcome), scenario.name);
          const failure = Result.isFailure(outcome) ? outcome.failure : null;
          assert.isTrue(isProjectMemoryExtractionError(failure), scenario.name);
          if (!isProjectMemoryExtractionError(failure)) return;
          assert.equal(failure.category, scenario.category, scenario.name);
          // Only a transient failure goes back to the worker's queue.
          assert.equal(failure.retryable, scenario.category === "transient", scenario.name);
          assert.notInclude(failure.detail, GATEWAY_KEY);
          assert.notInclude(failure.detail, GATEWAY_ROUTE.baseUrl);
          assert.isAtMost(failure.detail.length, 241);
        }).pipe(Effect.provide(layer));
      }
    }),
);

it.live(
  "a reply with the wrong structure is corrected once, and the corrected reply becomes memory",
  () =>
    Effect.gen(function* () {
      // A small model's first reply as it came back: no tags, and each file under "path".
      const REPLY_ONLY = "REPLY-ONLY-7f3a the signing key was rotated";
      const lesson = "Rotate the signing key first, then roll the deploy.";
      const prompts: string[] = [];
      const layer = gatewayHarness({
        grants: { [GATEWAY]: gatewayGrant() },
        fetchImpl: async (_url, init) => {
          prompts.push(JSON.parse(String(init?.body)).messages[0].content);
          return apiReply(
            prompts.length === 1
              ? {
                  entries: [
                    {
                      category: "LESSONS",
                      title: REPLY_ONLY,
                      body: lesson,
                      files: [{ path: "src/deploy.ts", line: 12 }],
                    },
                  ],
                }
              : {
                  entries: [
                    {
                      category: "LESSONS",
                      title: "Rotate keys before deploys",
                      body: lesson,
                      tags: ["deploys"],
                      files: [{ relativePath: "src/deploy.ts", line: 12 }],
                      supersedesEntryId: null,
                    },
                  ],
                },
          );
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
        const projectId = ProjectId.make("project:http-corrected");
        const threadId = ThreadId.make("thread:http-corrected");
        const runId = RunId.make("run:http-corrected");
        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          providerInstanceId: CODEX_INSTANCE,
          checkpointFiles: [{ path: "src/deploy.ts", additions: 5, deletions: 1 }],
        });
        const outcome = yield* extractor
          .extractForRun({
            projectId,
            threadId,
            runId,
            modelSelection: { instanceId: GATEWAY, model: "group/memory" },
            authorization: HTTP_AUTHORIZATION,
          })
          .pipe(Effect.result);

        assert.isTrue(Result.isSuccess(outcome));
        const plan = Result.isSuccess(outcome) ? outcome.success : null;
        assert.equal(plan?.status, "extracted");
        assert.equal(plan?.drafts[0]?.title, "Rotate keys before deploys");
        assert.deepEqual(plan?.drafts[0]?.files, [{ relativePath: "src/deploy.ts", line: 12 }]);
        assert.lengthOf(prompts, 2);
        assert.include(prompts[1], "did not follow the required structure");
        assert.notInclude(prompts[1], "REPLY-ONLY");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("a granted generator's reply becomes memory, and the notes it used are consumed", () =>
  Effect.gen(function* () {
    const requests: Array<{ url: string; model: string }> = [];
    const layer = gatewayHarness({
      grants: { [GATEWAY]: gatewayGrant() },
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), model: JSON.parse(String(init?.body)).model });
        return apiReply({ entries: [candidate("Rotate keys before deploys")] });
      },
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = ProjectId.make("project:http-commit");
      const threadId = ThreadId.make("thread:http-commit");
      const runId = RunId.make("run:http-commit");
      yield* seedProjectThreadRun(sql, {
        projectId,
        threadId,
        runId,
        providerInstanceId: CODEX_INSTANCE,
        checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
      });
      const environmentId = yield* memory.resolveEnvironmentId();
      const note = yield* memory.recordNote({
        projectId,
        threadId,
        runId,
        category: "LESSONS",
        title: "Rotate keys before deploys",
        body: "Rotate the signing key first, then roll the deploy.",
        tags: [],
        files: [],
      });

      const plan = yield* extractor.extractForRun({
        projectId,
        threadId,
        runId,
        modelSelection: { instanceId: GATEWAY, model: "group/memory" },
        authorization: HTTP_AUTHORIZATION,
      });
      assert.equal(plan.status, "extracted");
      assert.deepEqual(plan.consumedNoteIds, [note.noteId]);

      const committed = yield* memory.commitCapture({
        environmentId,
        taskId: `pm_capture:${runId}`,
        projectId,
        threadId,
        runId,
        entries: plan.drafts,
        expectedRevision: plan.baseRevision,
        expectedGeneration: plan.baseGeneration,
        consumedNoteIds: plan.consumedNoteIds,
      });
      assert.equal(committed.outcome, "applied");
      assert.deepEqual(requests, [
        { url: "https://gateway.example/team-a/v1/chat/completions", model: "group/memory" },
      ]);
      const active = yield* memory.listEntries({ projectId, status: "active" });
      assert.equal(active.entries[0]?.title, "Rotate keys before deploys");
      assert.equal(active.entries[0]?.source.kind, "explicit_note");
      const [used] = yield* memory.listNotes({ projectId, threadId });
      assert.equal(used?.status, "consumed");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a run finds its own note behind hundreds that refused routes left pending", () =>
  Effect.gen(function* () {
    const layer = gatewayHarness({
      grants: { [GATEWAY]: gatewayGrant() },
      fetchImpl: async () => apiReply({ entries: [candidate("Rotate keys before deploys")] }),
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
      const memory = yield* ProjectMemoryService.ProjectMemoryService;
      const projectId = ProjectId.make("project:http-crowded");
      const threadId = ThreadId.make("thread:http-crowded");
      const runId = RunId.make("run:http-crowded");
      yield* seedProjectThreadRun(sql, {
        projectId,
        threadId,
        runId,
        providerInstanceId: CODEX_INSTANCE,
        checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
      });
      // Each note stayed pending with its own run when that run's route was refused. None is
      // this run's to use, and together they are more than one scan of the notes returns.
      for (let index = 0; index < PROJECT_MEMORY_MAX_SCAN_ROWS; index++) {
        yield* memory.recordNote({
          projectId,
          threadId,
          runId: RunId.make(`run:refused-${index}`),
          category: "LESSONS",
          title: `Refused note ${index}`,
          body: "Left pending by a route that was refused.",
          tags: [],
          files: [],
        });
      }
      yield* TestClock.adjust("1 minute");
      const note = yield* memory.recordNote({
        projectId,
        threadId,
        runId,
        category: "LESSONS",
        title: "Rotate keys before deploys",
        body: "Rotate the signing key first, then roll the deploy.",
        tags: [],
        files: [],
      });

      const plan = yield* extractor.extractForRun({
        projectId,
        threadId,
        runId,
        modelSelection: { instanceId: GATEWAY, model: "group/memory" },
        authorization: HTTP_AUTHORIZATION,
      });
      assert.equal(plan.status, "extracted");
      assert.deepEqual(plan.consumedNoteIds, [note.noteId]);
    }).pipe(Effect.provide(layer));
  }),
);

const SAME_NAME_ROUTE = {
  kind: "http",
  instanceId: CODEX_INSTANCE,
  generatorKind: "openaiCompatible",
  baseUrl: "https://gateway.example/team-a/v1",
  includesConversationSummary: false,
} as const;
const PROVIDER_ROUTE = { kind: "provider", instanceId: CODEX_INSTANCE } as const;
/** The extractor's own read of conversation text, unlike the policy's isolation checks. */
const CONVERSATION_READ_RE =
  /SELECT role, streaming, payload_json AS "payloadJson"\s+FROM orchestration_v2_projection_messages/;

it.effect("an extraction stays on the route it was pinned to, whatever the settings say now", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:pinned-route");
    const threadId = ThreadId.make("thread:pinned-route");
    const runId = RunId.make("run:pinned-route");
    const pinnedHttp = (
      mutate: (
        settings: ServerSettings.ServerSettingsService["Service"],
      ) => Effect.Effect<unknown, ServerSettingsError>,
      name: string,
    ) =>
      Effect.gen(function* () {
        let httpRequests = 0;
        let agentRequests = 0;
        const layer = makeExtractorHarness({
          settings: {
            textGenerationModelSelection: { instanceId: CODEX_INSTANCE, model: "group/memory" },
            textGenerators: {
              [CODEX_INSTANCE]: { ...GATEWAY_ROUTE, apiKey: GATEWAY_KEY, enabled: true },
            },
            projectMemoryHttpGrants: { [CODEX_INSTANCE]: gatewayGrant() },
          },
          // A coding agent answers to the same id as the text generator.
          providerInstances: [
            makeFakeProviderInstance({
              instanceId: CODEX_INSTANCE,
              driver: "codex",
              extractProjectMemory: () =>
                Effect.sync(() => {
                  agentRequests++;
                  return { entries: [] };
                }),
            }),
          ],
          useRealTextGenerationLayer: true,
          fetchImpl: async () => {
            httpRequests++;
            return apiReply({ entries: [candidate("never kept")] });
          },
        });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
          yield* seedProjectThreadRun(sql, {
            projectId,
            threadId,
            runId,
            providerInstanceId: CODEX_INSTANCE,
            checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
          });
          yield* mutate(yield* ServerSettings.ServerSettingsService);
          const denied = yield* Effect.flip(
            extractor.extractForRun({
              projectId,
              threadId,
              runId,
              modelSelection: { instanceId: CODEX_INSTANCE, model: "group/memory" },
              authorization: {
                allowedProviderInstanceIds: [CODEX_INSTANCE],
                allowHttpTextGenerators: true,
              },
              expectedRoute: SAME_NAME_ROUTE,
            }),
          );
          assert.isTrue(isProjectMemoryError(denied), name);
          if (isProjectMemoryError(denied)) {
            assert.equal(denied.denialReason, "unauthorized_route", name);
          }
          assert.equal(httpRequests, 0, name);
          assert.equal(agentRequests, 0, name);
        }).pipe(Effect.provide(layer));
      });

    // The generator is gone, and a coding agent with the same id is there to catch the request.
    yield* pinnedHttp(
      (settings) => settings.updateSettings({ textGenerators: { [CODEX_INSTANCE]: null } }),
      "removed",
    );
    // It was replaced by another generator at another address, granted like the first.
    yield* pinnedHttp(
      (settings) =>
        settings.updateSettings({
          textGenerators: {
            [CODEX_INSTANCE]: {
              ...GATEWAY_ROUTE,
              baseUrl: "https://gateway.example/team-b/v1",
              apiKey: GATEWAY_KEY,
              enabled: true,
            },
          },
          projectMemoryHttpGrants: {
            [CODEX_INSTANCE]: gatewayGrant({
              baseUrl: "https://gateway.example/team-b/v1",
            }),
          },
        }),
      "replaced",
    );
  }),
);

it.effect("an extraction pinned to a coding agent is refused once a generator takes its id", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:pinned-route");
    const threadId = ThreadId.make("thread:pinned-route");
    const runId = RunId.make("run:pinned-route");
    // The route was pinned to the coding agent, and a granted generator now has its id.
    const pinnedProvider = Effect.gen(function* () {
      let httpRequests = 0;
      let agentRequests = 0;
      const layer = makeExtractorHarness({
        settings: { textGenerationModelSelection: { instanceId: CODEX_INSTANCE, model: "m" } },
        providerInstances: [
          makeFakeProviderInstance({
            instanceId: CODEX_INSTANCE,
            driver: "codex",
            extractProjectMemory: () =>
              Effect.sync(() => {
                agentRequests++;
                return { entries: [] };
              }),
          }),
        ],
        useRealTextGenerationLayer: true,
        fetchImpl: async () => {
          httpRequests++;
          return apiReply({ entries: [candidate("never kept")] });
        },
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
        yield* seedProjectThreadRun(sql, {
          projectId,
          threadId,
          runId,
          providerInstanceId: CODEX_INSTANCE,
          checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
        });
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          textGenerators: {
            [CODEX_INSTANCE]: { ...GATEWAY_ROUTE, apiKey: GATEWAY_KEY, enabled: true },
          },
          projectMemoryHttpGrants: { [CODEX_INSTANCE]: gatewayGrant() },
        });
        const denied = yield* Effect.flip(
          extractor.extractForRun({
            projectId,
            threadId,
            runId,
            modelSelection: { instanceId: CODEX_INSTANCE, model: "group/memory" },
            authorization: {
              allowedProviderInstanceIds: [CODEX_INSTANCE],
              allowHttpTextGenerators: true,
            },
            expectedRoute: PROVIDER_ROUTE,
          }),
        );
        assert.isTrue(isProjectMemoryError(denied));
        if (isProjectMemoryError(denied)) assert.equal(denied.denialReason, "unauthorized_route");
        assert.equal(httpRequests, 0);
        assert.equal(agentRequests, 0);
      }).pipe(Effect.provide(layer));
    });
    yield* pinnedProvider;
  }),
);

it.live("an API echoing the key in any form gets none of it into an extraction failure", () =>
  Effect.gen(function* () {
    const encoded = encodeURIComponent(GATEWAY_KEY);
    const prefix = GATEWAY_KEY.slice(0, 12);
    const secrets = [GATEWAY_KEY, encoded, prefix, encodeURIComponent(prefix)];
    const layer = gatewayHarness({
      grants: { [GATEWAY]: gatewayGrant() },
      fetchImpl: async () =>
        apiReply(`Incorrect API key provided: ${encoded} (looked like ${prefix})`, 401),
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
      const projectId = ProjectId.make("project:http-echo");
      const threadId = ThreadId.make("thread:http-echo");
      const runId = RunId.make("run:http-echo");
      yield* seedProjectThreadRun(sql, {
        projectId,
        threadId,
        runId,
        providerInstanceId: CODEX_INSTANCE,
        checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
      });
      const failure = yield* Effect.flip(
        extractor.extractForRun({
          projectId,
          threadId,
          runId,
          modelSelection: { instanceId: GATEWAY, model: "group/memory" },
          authorization: HTTP_AUTHORIZATION,
          expectedRoute: {
            kind: "http",
            instanceId: GATEWAY,
            generatorKind: "openaiCompatible",
            baseUrl: GATEWAY_ROUTE.baseUrl,
            includesConversationSummary: false,
          },
        }),
      );
      assert.isTrue(isProjectMemoryExtractionError(failure));
      if (!isProjectMemoryExtractionError(failure)) return;
      assert.equal(failure.category, "auth");
      // The message is what the worker stores, and the cause chain is what a log would print.
      const everything = `${failure.message}\n${failure.detail}\n${Cause.pretty(Cause.fail(failure))}`;
      for (const secret of secrets) {
        assert.notInclude(everything, secret);
      }
      assert.include(failure.detail, "rejected the API key");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("no conversation row is read unless the grant allows excerpts", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:http-no-read");
    const threadId = ThreadId.make("thread:http-no-read");
    const runId = RunId.make("run:http-no-read");
    const CANARY = "CANARY-9d2e the deployment rotated the signing key at dawn";
    const run = (grantedSummary: boolean, asked: boolean) =>
      Effect.gen(function* () {
        const queries: string[] = [];
        const layer = makeExtractorHarness({
          settings: {
            textGenerators: { [GATEWAY]: { ...GATEWAY_ROUTE, apiKey: GATEWAY_KEY, enabled: true } },
            projectMemoryHttpGrants: {
              [GATEWAY]: gatewayGrant({ includeConversationSummary: grantedSummary }),
            },
          },
          useRealTextGenerationLayer: true,
          onSqlQuery: (text) => queries.push(text),
          fetchImpl: async () => apiReply({ entries: [candidate("kept")] }),
        });
        return yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const extractor = yield* ProjectMemoryExtractor.ProjectMemoryExtractor;
          yield* seedProjectThreadRun(sql, {
            projectId,
            threadId,
            runId,
            providerInstanceId: CODEX_INSTANCE,
            checkpointFiles: [{ path: "src/app.ts", additions: 5, deletions: 1 }],
          });
          yield* seedMessage(sql, {
            threadId,
            runId,
            id: `msg:${runId}`,
            role: "assistant",
            text: CANARY,
          });
          yield* extractor
            .extractForRun({
              projectId,
              threadId,
              runId,
              modelSelection: { instanceId: GATEWAY, model: "group/memory" },
              authorization: {
                ...HTTP_AUTHORIZATION,
                ...(asked
                  ? {
                      allowConversationSummary: true,
                      allowedConversationSummaryInstanceIds: [GATEWAY],
                    }
                  : {}),
              },
              ...(asked ? { includeConversationSummary: true } : {}),
              expectedRoute: {
                kind: "http",
                instanceId: GATEWAY,
                generatorKind: "openaiCompatible",
                baseUrl: GATEWAY_ROUTE.baseUrl,
                includesConversationSummary: asked && grantedSummary,
              },
            })
            .pipe(Effect.result);
          // The table is still touched by the access policy's isolation checks and by seeding,
          // so what is counted is the one read that lifts conversation text out of it.
          assert.isAbove(queries.length, 0);
          assert.isAbove(
            queries.filter((text) => text.includes("orchestration_v2_projection_messages")).length,
            0,
          );
          return queries.filter((text) => CONVERSATION_READ_RE.test(text)).length;
        }).pipe(Effect.provide(layer));
      });
    assert.equal(yield* run(false, false), 0);
    assert.equal(yield* run(false, true), 0);
    assert.equal(yield* run(true, true), 2);
  }),
);
