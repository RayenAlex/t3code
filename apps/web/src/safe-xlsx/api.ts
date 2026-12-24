import {
  SAFE_DATA_ROUTES,
  type SafeDataAuditRecord,
  type SafeDataBrowseViewJsonResponse,
  type SafeDataConnectionDeleteResponse,
  type SafeDataConnectionsListResponse,
  type SafeDataConnectionTestRequest,
  type SafeDataConnectionTestResponse,
  type SafeDataConnectionUpsertRequest,
  type SafeDataConnectionUpsertResponse,
  type SafeDataDatasetDeleteResponse,
  type SafeDataDatasetPolicyRequest,
  type SafeDataDatasetsListResponse,
  type SafeDataDatasetPolicyResponse,
  type SafeDataDatasetPreviewResponse,
  type SafeDataDatasetSummary,
  type SafeDataErrorPayload,
  type SafeDataExportTicketResponse,
  type SafeDataHealthResponse,
  type SafeDataInterceptRecordRequest,
  type SafeDataInterceptRecordResponse,
  type SafeDataRecordAllowRequest,
  type SafeDataRecordAllowResponse,
  type SafeDataRecordDetailResponse,
  type SafeDataRecordRevealRequest,
  type SafeDataRecordRevealResponse,
  type SafeDataRecordsListResponse,
  type SafeDataStagingApproveCommitRequest,
  type SafeDataStagingApproveCommitResponse,
  type SafeDataStagingDiffResponse,
  type SafeDataStagingDiscardResponse,
} from "@t3tools/contracts/safeData";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type AuthorizedRemoteHttpEnvironment } from "@t3tools/client-runtime/authorization";
import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedHttpAuthorization,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { mSource as m, msg } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export class SafeDataApiError extends Schema.TaggedError<
  SafeDataApiError,
  { readonly brand: unique symbol }
>()("SafeDataApiError", {
  status: Schema.Number,
  code: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }

  get isDaemonUnreachable(): boolean {
    return (
      this.status === 0 ||
      this.status === 502 ||
      this.status === 503 ||
      this.code === "safe_data_daemon_unreachable" ||
      this.code === "safe_data_disabled" ||
      this.code === "not_running" ||
      this.code === "network_error"
    );
  }
}

const isSafeDataApiErrorSchema = Schema.is(SafeDataApiError);

export function isSafeDataApiError(error: unknown): error is SafeDataApiError {
  return isSafeDataApiErrorSchema(error);
}

export function isSafeDataUnavailableError(error: unknown): boolean {
  return isSafeDataApiError(error) && error.isDaemonUnreachable;
}

interface RemoteEnvironmentAuthorizationService {
  readonly authorizeDirectDpopHttp: (
    connection: NonNullable<
      Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>["directConnection"]
    >,
    rejectedAccessToken?: string,
  ) => Effect.Effect<Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>, Error>;
  readonly authorizeDpopHttp: (input: {
    readonly expectedEnvironmentId: EnvironmentId;
    readonly rejectedAccessToken?: string;
  }) => Effect.Effect<AuthorizedRemoteHttpEnvironment, Error>;
}

const RemoteEnvironmentAuthorizationTag = Context.Service<
  RemoteEnvironmentAuthorizationService,
  RemoteEnvironmentAuthorizationService
>("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization");

interface ResolvedRequestContext {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly credentials: RequestCredentials;
  readonly retryDpop?: (rejectedToken: string) => Promise<ResolvedRequestContext>;
}

const resolveEnvironmentRequestContext = (
  environmentId: EnvironmentId,
  method: "GET" | "POST",
  pathAndQuery: string,
  signal?: AbortSignal,
  rejectedAccessToken?: string,
): Promise<ResolvedRequestContext> =>
  Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((runtimeContext) =>
        Effect.provide(
          Effect.gen(function* () {
            const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
            if (Option.isNone(registry)) {
              return yield* new SafeDataApiError({
                status: 0,
                code: "safe_data_environment_unavailable",
                reason: m(
                  msg("Target environment registry is not ready; request blocked (Fail-Closed)."),
                ),
              });
            }
            const prepared = yield* registry.value
              .run(
                environmentId,
                Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
                  SubscriptionRef.get(supervisor.prepared),
                ),
              )
              .pipe(Effect.orElseSucceed(() => Option.none()));

            if (Option.isNone(prepared)) {
              return yield* new SafeDataApiError({
                status: 0,
                code: "safe_data_environment_unavailable",
                reason: m(
                  msg(
                    "Target environment connection is not ready; request blocked to avoid uploading to the wrong server.",
                  ),
                ),
              });
            }

            const connection = prepared.value;
            const base = new URL(connection.httpBaseUrl);
            const targetUrl = new URL(pathAndQuery, base).toString();
            const authorization = connection.httpAuthorization;

            if (authorization === null) {
              return {
                url: targetUrl,
                headers: {},
                credentials: "include" as const,
              };
            }

            if (authorization._tag === "Bearer") {
              return {
                url: targetUrl,
                headers: { authorization: `Bearer ${authorization.token}` },
                credentials: "omit" as const,
              };
            }

            const remoteAuth = yield* Effect.serviceOption(RemoteEnvironmentAuthorizationTag);
            const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
            if (Option.isNone(remoteAuth) || Option.isNone(signer)) {
              return yield* new SafeDataApiError({
                status: 0,
                code: "safe_data_auth_unavailable",
                reason: m(
                  msg(
                    "Remote environment DPoP signer is unavailable; request blocked (Fail-Closed).",
                  ),
                ),
              });
            }

            let signedUrl = targetUrl;
            let accessToken: string;
            if (authorization.directConnection !== undefined) {
              const directAuth = yield* remoteAuth.value.authorizeDirectDpopHttp(
                authorization.directConnection,
                rejectedAccessToken,
              );
              accessToken = directAuth.accessToken;
            } else {
              const relayAuth = yield* remoteAuth.value.authorizeDpopHttp({
                expectedEnvironmentId: connection.environmentId,
                ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
              });
              if (connection.target._tag === "RelayConnectionTarget") {
                signedUrl = new URL(pathAndQuery, relayAuth.httpBaseUrl).toString();
              }
              accessToken = relayAuth.httpAuthorization.accessToken;
            }
            const proof = yield* signer.value.createProof({
              method,
              url: signedUrl,
              accessToken,
            });

            return {
              url: signedUrl,
              headers: {
                authorization: `DPoP ${accessToken}`,
                dpop: proof,
              },
              credentials: "omit" as const,
              retryDpop: (tokenToReject: string) =>
                resolveEnvironmentRequestContext(
                  environmentId,
                  method,
                  pathAndQuery,
                  signal,
                  tokenToReject,
                ),
            };
          }),
          runtimeContext,
        ),
      ),
    ),
    signal === undefined ? undefined : { signal },
  );

function extractErrorPayload(body: unknown, status: number): SafeDataErrorPayload {
  if (typeof body === "object" && body !== null) {
    const obj = body as Record<string, unknown>;
    const detail =
      typeof obj.detail === "object" && obj.detail !== null
        ? (obj.detail as Record<string, unknown>)
        : obj;
    const code =
      typeof detail.code === "string"
        ? detail.code
        : typeof obj.code === "string"
          ? obj.code
          : status >= 500
            ? "safe_data_daemon_unreachable"
            : "safe_data_request_failed";
    const message =
      typeof detail.message === "string"
        ? detail.message
        : typeof obj.message === "string"
          ? obj.message
          : typeof obj.detail === "string"
            ? obj.detail
            : m(msg`Safe Data request failed (HTTP ${{ status }}).`);
    return { code, message };
  }
  return {
    code: status >= 500 ? "safe_data_daemon_unreachable" : "safe_data_request_failed",
    message: m(msg`Safe Data request failed (HTTP ${{ status }}).`),
  };
}

async function performFetch(
  environmentId: EnvironmentId,
  method: "GET" | "POST",
  pathAndQuery: string,
  init?: {
    readonly body?: BodyInit;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
  },
): Promise<Response> {
  const signal = init?.signal;
  signal?.throwIfAborted();
  let ctx: ResolvedRequestContext;
  try {
    ctx = await resolveEnvironmentRequestContext(environmentId, method, pathAndQuery, signal);
  } catch (cause) {
    signal?.throwIfAborted();
    if (isSafeDataApiError(cause)) {
      throw cause;
    }
    throw new SafeDataApiError({
      status: 0,
      code: "safe_data_environment_unavailable",
      reason:
        cause instanceof Error && cause.message
          ? cause.message
          : m(
              msg(
                "Could not resolve target environment credentials; request blocked (Fail-Closed).",
              ),
            ),
    });
  }

  const runOnce = async (current: ResolvedRequestContext): Promise<Response> => {
    signal?.throwIfAborted();
    try {
      return await globalThis.fetch(current.url, {
        method,
        credentials: current.credentials,
        redirect: "error",
        ...(signal === undefined ? {} : { signal }),
        headers: {
          ...current.headers,
          ...init?.headers,
        },
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });
    } catch (cause) {
      signal?.throwIfAborted();
      throw new SafeDataApiError({
        status: 0,
        code: "safe_data_daemon_unreachable",
        reason:
          cause instanceof Error && cause.message
            ? cause.message
            : m(msg("Could not reach Safe Data service.")),
      });
    }
  };

  let response = await runOnce(ctx);
  if (response.status === 401 && ctx.retryDpop) {
    const authHeader = ctx.headers.authorization;
    const rejectedToken = authHeader?.startsWith("DPoP ")
      ? authHeader.slice("DPoP ".length)
      : undefined;
    if (rejectedToken) {
      const refreshed = await ctx.retryDpop(rejectedToken).catch(() => null);
      signal?.throwIfAborted();
      if (refreshed) {
        await response.body?.cancel();
        response = await runOnce(refreshed);
      }
    }
  }

  if (!response.ok) {
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      signal?.throwIfAborted();
      parsed = null;
    }
    const payload = extractErrorPayload(parsed, response.status);
    throw new SafeDataApiError({
      status: response.status,
      code: payload.code,
      reason: payload.message,
    });
  }

  return response;
}

async function requestJson<T>(
  environmentId: EnvironmentId,
  method: "GET" | "POST",
  pathAndQuery: string,
  jsonBody?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const init = {
    ...(jsonBody === undefined
      ? {}
      : {
          body: JSON.stringify(jsonBody),
          headers: { "content-type": "application/json" },
        }),
    ...(signal === undefined ? {} : { signal }),
  };
  const response = await performFetch(environmentId, method, pathAndQuery, init);
  const result: unknown = await response.json();
  signal?.throwIfAborted();
  return result as T;
}

export interface SafeDataClient {
  readonly health: (environmentId: EnvironmentId) => Promise<SafeDataHealthResponse>;
  readonly listConnections: (
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ) => Promise<SafeDataConnectionsListResponse>;
  readonly upsertConnection: (
    environmentId: EnvironmentId,
    body: SafeDataConnectionUpsertRequest,
    signal?: AbortSignal,
  ) => Promise<SafeDataConnectionUpsertResponse>;
  readonly testConnection: (
    environmentId: EnvironmentId,
    body: SafeDataConnectionTestRequest,
    signal?: AbortSignal,
  ) => Promise<SafeDataConnectionTestResponse>;
  readonly deleteConnection: (
    environmentId: EnvironmentId,
    name: string,
    signal?: AbortSignal,
  ) => Promise<SafeDataConnectionDeleteResponse>;
  readonly listDatasets: (
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ) => Promise<SafeDataDatasetsListResponse>;
  readonly uploadDataset: (
    environmentId: EnvironmentId,
    file: File,
  ) => Promise<SafeDataDatasetSummary>;
  readonly previewDataset: (
    environmentId: EnvironmentId,
    datasetId: string,
    options?: { readonly sheet?: string; readonly limit?: number },
    signal?: AbortSignal,
  ) => Promise<SafeDataDatasetPreviewResponse>;
  readonly updateDatasetPolicy: (
    environmentId: EnvironmentId,
    datasetId: string,
    policy: SafeDataDatasetPolicyRequest,
  ) => Promise<SafeDataDatasetPolicyResponse>;
  readonly deleteDataset: (
    environmentId: EnvironmentId,
    datasetId: string,
  ) => Promise<SafeDataDatasetDeleteResponse>;
  readonly listRecords: (
    environmentId: EnvironmentId,
    options?: {
      readonly source?: "all" | "db" | "xlsx";
      readonly q?: string;
      readonly datasetId?: string;
      readonly limit?: number;
      readonly offset?: number;
    },
    signal?: AbortSignal,
  ) => Promise<SafeDataRecordsListResponse>;
  readonly getRecord: (
    environmentId: EnvironmentId,
    recordId: string,
    source?: "all" | "db" | "xlsx",
    signal?: AbortSignal,
  ) => Promise<SafeDataRecordDetailResponse>;
  readonly revealRecord: (
    environmentId: EnvironmentId,
    recordId: string,
    body: SafeDataRecordRevealRequest,
    signal?: AbortSignal,
  ) => Promise<SafeDataRecordRevealResponse>;
  readonly allowRecord: (
    environmentId: EnvironmentId,
    recordId: string,
    body: SafeDataRecordAllowRequest,
    signal?: AbortSignal,
  ) => Promise<SafeDataRecordAllowResponse>;
  readonly recordIntercept: (
    environmentId: EnvironmentId,
    body: SafeDataInterceptRecordRequest,
  ) => Promise<SafeDataInterceptRecordResponse>;
  readonly getStagingDiff: (
    environmentId: EnvironmentId,
    stagingId: string,
    options?: { readonly offset?: number; readonly limit?: number },
    signal?: AbortSignal,
  ) => Promise<SafeDataStagingDiffResponse>;
  readonly approveCommitStaging: (
    environmentId: EnvironmentId,
    stagingId: string,
    body: SafeDataStagingApproveCommitRequest,
    signal?: AbortSignal,
  ) => Promise<SafeDataStagingApproveCommitResponse>;
  readonly discardStaging: (
    environmentId: EnvironmentId,
    stagingId: string,
    signal?: AbortSignal,
  ) => Promise<SafeDataStagingDiscardResponse>;
  readonly createExportTicket: (
    environmentId: EnvironmentId,
    exportId: string,
    signal?: AbortSignal,
  ) => Promise<SafeDataExportTicketResponse>;
  readonly downloadExport: (
    environmentId: EnvironmentId,
    exportId: string,
    fallbackFilename?: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly filename: string }>;
  readonly viewBrowseJson: (
    environmentId: EnvironmentId,
    browseId: string,
    signal?: AbortSignal,
  ) => Promise<SafeDataBrowseViewJsonResponse>;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && String(value).length > 0) {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

function parseDownloadFilename(contentDisposition: string | null, fallback: string): string {
  if (!contentDisposition) return fallback;
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      return utf8Match[1];
    }
  }
  const plainMatch = /filename="([^"]+)"/i.exec(contentDisposition);
  return plainMatch?.[1] || fallback;
}

const liveSafeDataClient: SafeDataClient = {
  health: (environmentId) => requestJson(environmentId, "GET", SAFE_DATA_ROUTES.health),
  listConnections: (environmentId, signal) =>
    requestJson(environmentId, "GET", SAFE_DATA_ROUTES.listConnections, undefined, signal),
  upsertConnection: (environmentId, body, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.upsertConnection, body, signal),
  testConnection: (environmentId, body, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.testConnection, body, signal),
  deleteConnection: (environmentId, name, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.deleteConnection(name), {}, signal),
  listDatasets: (environmentId, signal) =>
    requestJson(environmentId, "GET", SAFE_DATA_ROUTES.listDatasets, undefined, signal),
  uploadDataset: async (environmentId, file) => {
    const formData = new FormData();
    formData.append("file", file, file.name);
    const response = await performFetch(environmentId, "POST", SAFE_DATA_ROUTES.uploadDataset, {
      body: formData,
    });
    return (await response.json()) as SafeDataDatasetSummary;
  },
  previewDataset: (environmentId, datasetId, options, signal) =>
    requestJson(
      environmentId,
      "GET",
      `${SAFE_DATA_ROUTES.previewDataset(datasetId)}${buildQuery({
        sheet: options?.sheet,
        limit: options?.limit,
      })}`,
      undefined,
      signal,
    ),
  updateDatasetPolicy: (environmentId, datasetId, policy) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.updateDatasetPolicy(datasetId), policy),
  deleteDataset: (environmentId, datasetId) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.deleteDataset(datasetId), {}),
  listRecords: (environmentId, options, signal) =>
    requestJson(
      environmentId,
      "GET",
      `${SAFE_DATA_ROUTES.listRecords}${buildQuery({
        source: options?.source,
        q: options?.q,
        dataset_id: options?.datasetId,
        limit: options?.limit,
        offset: options?.offset,
      })}`,
      undefined,
      signal,
    ),
  getRecord: (environmentId, recordId, source, signal) =>
    requestJson(
      environmentId,
      "GET",
      `${SAFE_DATA_ROUTES.getRecord(recordId)}${buildQuery({ source })}`,
      undefined,
      signal,
    ),
  revealRecord: (environmentId, recordId, body, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.revealRecord(recordId), body, signal),
  allowRecord: (environmentId, recordId, body, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.allowRecord(recordId), body, signal),
  recordIntercept: (environmentId, body) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.interceptRecord, body),
  getStagingDiff: (environmentId, stagingId, options, signal) =>
    requestJson(
      environmentId,
      "GET",
      `${SAFE_DATA_ROUTES.getStagingDiff(stagingId)}${buildQuery({
        offset: options?.offset,
        limit: options?.limit,
      })}`,
      undefined,
      signal,
    ),
  approveCommitStaging: (environmentId, stagingId, body, signal) =>
    requestJson(
      environmentId,
      "POST",
      SAFE_DATA_ROUTES.approveCommitStaging(stagingId),
      body,
      signal,
    ),
  discardStaging: (environmentId, stagingId, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.discardStaging(stagingId), {}, signal),
  createExportTicket: (environmentId, exportId, signal) =>
    requestJson(environmentId, "POST", SAFE_DATA_ROUTES.createExportTicket(exportId), {}, signal),
  downloadExport: async (environmentId, exportId, fallbackFilename, signal) => {
    const ticket = await liveSafeDataClient.createExportTicket(environmentId, exportId, signal);
    const response = await performFetch(
      environmentId,
      "GET",
      `${SAFE_DATA_ROUTES.downloadExport(exportId)}${buildQuery({ ticket: ticket.ticket })}`,
      signal === undefined ? undefined : { signal },
    );
    const filename = parseDownloadFilename(
      response.headers.get("content-disposition"),
      fallbackFilename ?? `${exportId}.xlsx`,
    );
    const blob = await response.blob();
    signal?.throwIfAborted();
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
    return { filename };
  },
  viewBrowseJson: (environmentId, browseId, signal) =>
    requestJson(
      environmentId,
      "GET",
      `${SAFE_DATA_ROUTES.viewBrowse(browseId)}${buildQuery({ format: "json" })}`,
      undefined,
      signal,
    ),
};

let activeClient: SafeDataClient = liveSafeDataClient;

export const safeDataApi: SafeDataClient = {
  health: (...args) => activeClient.health(...args),
  listConnections: (...args) => activeClient.listConnections(...args),
  upsertConnection: (...args) => activeClient.upsertConnection(...args),
  testConnection: (...args) => activeClient.testConnection(...args),
  deleteConnection: (...args) => activeClient.deleteConnection(...args),
  listDatasets: (...args) => activeClient.listDatasets(...args),
  uploadDataset: (...args) => activeClient.uploadDataset(...args),
  previewDataset: (...args) => activeClient.previewDataset(...args),
  updateDatasetPolicy: (...args) => activeClient.updateDatasetPolicy(...args),
  deleteDataset: (...args) => activeClient.deleteDataset(...args),
  listRecords: (...args) => activeClient.listRecords(...args),
  getRecord: (...args) => activeClient.getRecord(...args),
  revealRecord: (...args) => activeClient.revealRecord(...args),
  allowRecord: (...args) => activeClient.allowRecord(...args),
  recordIntercept: (...args) => activeClient.recordIntercept(...args),
  getStagingDiff: (...args) => activeClient.getStagingDiff(...args),
  approveCommitStaging: (...args) => activeClient.approveCommitStaging(...args),
  discardStaging: (...args) => activeClient.discardStaging(...args),
  createExportTicket: (...args) => activeClient.createExportTicket(...args),
  downloadExport: (...args) => activeClient.downloadExport(...args),
  viewBrowseJson: (...args) => activeClient.viewBrowseJson(...args),
};

export function __setSafeDataClientForTests(client?: SafeDataClient | null): void {
  activeClient = client ?? liveSafeDataClient;
}

export type { SafeDataAuditRecord };
