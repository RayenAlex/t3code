import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedString } from "./baseSchemas.ts";

export const SafeDataTier = Schema.Literals(["L1", "L2"]);
export type SafeDataTier = typeof SafeDataTier.Type;

export const SafeDataSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  defaultTier: SafeDataTier.pipe(Schema.withDecodingDefault(Effect.succeed("L1" as const))),
  blockProtectedSpreadsheets: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  daemonEndpoint: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  daemonCommand: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  daemonDataDir: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  daemonPort: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  autoStartDaemon: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type SafeDataSettings = typeof SafeDataSettings.Type;

export const DEFAULT_SAFE_DATA_SETTINGS: SafeDataSettings = Schema.decodeSync(SafeDataSettings)({});

export const SafeDataSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  defaultTier: Schema.optionalKey(SafeDataTier),
  blockProtectedSpreadsheets: Schema.optionalKey(Schema.Boolean),
  daemonEndpoint: Schema.optionalKey(TrimmedString),
  daemonCommand: Schema.optionalKey(TrimmedString),
  daemonDataDir: Schema.optionalKey(TrimmedString),
  daemonPort: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))),
  ),
  autoStartDaemon: Schema.optionalKey(Schema.Boolean),
});
export type SafeDataSettingsPatch = typeof SafeDataSettingsPatch.Type;

export const SAFE_DATA_ROUTE_PREFIX = "/api/safe-data" as const;
export const SAFE_DATA_REQUIRED_ERROR_CODE = "safe_data_required" as const;

const SAFE_INGEST_EXTENSION_SET = new Set<string>([".xlsx"]);
const BLOCKED_SIBLING_EXTENSION_SET = new Set<string>([".xls", ".csv"]);

const SAFE_INGEST_MIME_TYPES = new Set<string>([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const BLOCKED_SIBLING_MIME_TYPES = new Set<string>([
  "application/vnd.ms-excel",
  "text/csv",
  "application/csv",
  "text/x-csv",
  "application/x-csv",
]);

function extractNormalizedExtension(fileName: string | null | undefined): string | null {
  if (!fileName) return null;
  const trimmed = fileName.trim();
  if (!trimmed) return null;
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
  const baseName = withoutQuery.split(/[/\\]/).at(-1) ?? "";
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) return null;
  return baseName.slice(dotIndex).toLowerCase();
}

function normalizeMimeType(mimeType: string | null | undefined): string | null {
  if (!mimeType) return null;
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  return base && base.length > 0 ? base : null;
}

export function isSafeIngestSupportedSpreadsheetFile(
  fileName: string | null | undefined,
  mimeType?: string | null,
): boolean {
  const ext = extractNormalizedExtension(fileName);
  if (ext !== null && SAFE_INGEST_EXTENSION_SET.has(ext)) {
    return true;
  }
  const normalizedMime = normalizeMimeType(mimeType);
  return normalizedMime !== null && SAFE_INGEST_MIME_TYPES.has(normalizedMime);
}

export function isProtectedSpreadsheetFile(
  fileName: string | null | undefined,
  mimeType?: string | null,
  options?: { readonly blockProtectedSpreadsheets?: boolean | undefined },
): boolean {
  if (isSafeIngestSupportedSpreadsheetFile(fileName, mimeType)) {
    return true;
  }
  if (options?.blockProtectedSpreadsheets === false) {
    return false;
  }
  const ext = extractNormalizedExtension(fileName);
  if (ext !== null && BLOCKED_SIBLING_EXTENSION_SET.has(ext)) {
    return true;
  }
  const normalizedMime = normalizeMimeType(mimeType);
  return normalizedMime !== null && BLOCKED_SIBLING_MIME_TYPES.has(normalizedMime);
}

export function formatSafeDatasetHandle(datasetId: string, mode: SafeDataTier): string {
  return `[SafeDataset: ${datasetId} | mode=${mode}]`;
}

export const SAFE_DATA_ROUTES = {
  health: `${SAFE_DATA_ROUTE_PREFIX}/health`,
  listDatasets: `${SAFE_DATA_ROUTE_PREFIX}/datasets`,
  listConnections: `${SAFE_DATA_ROUTE_PREFIX}/connections`,
  upsertConnection: `${SAFE_DATA_ROUTE_PREFIX}/connections`,
  testConnection: `${SAFE_DATA_ROUTE_PREFIX}/connections/test`,
  deleteConnection: (name: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/connections/${encodeURIComponent(name)}/delete`,
  uploadDataset: `${SAFE_DATA_ROUTE_PREFIX}/datasets`,
  previewDataset: (datasetId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/datasets/${encodeURIComponent(datasetId)}/preview`,
  updateDatasetPolicy: (datasetId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/datasets/${encodeURIComponent(datasetId)}/policy`,
  deleteDataset: (datasetId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/datasets/${encodeURIComponent(datasetId)}/delete`,
  listRecords: `${SAFE_DATA_ROUTE_PREFIX}/records`,
  getRecord: (recordId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/records/${encodeURIComponent(recordId)}`,
  revealRecord: (recordId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/records/${encodeURIComponent(recordId)}/reveal`,
  allowRecord: (recordId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/records/${encodeURIComponent(recordId)}/allow`,
  interceptRecord: `${SAFE_DATA_ROUTE_PREFIX}/records/intercept`,
  listStagings: `${SAFE_DATA_ROUTE_PREFIX}/stagings`,
  getStagingDiff: (stagingId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/stagings/${encodeURIComponent(stagingId)}/diff`,
  approveCommitStaging: (stagingId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/stagings/${encodeURIComponent(stagingId)}/approve-commit`,
  discardStaging: (stagingId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/stagings/${encodeURIComponent(stagingId)}/discard`,
  createExportTicket: (exportId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/exports/${encodeURIComponent(exportId)}/ticket`,
  downloadExport: (exportId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/exports/${encodeURIComponent(exportId)}/download`,
  viewBrowse: (browseId: string) =>
    `${SAFE_DATA_ROUTE_PREFIX}/view/${encodeURIComponent(browseId)}`,
} as const;

export interface SafeDataErrorPayload {
  readonly code: string;
  readonly message: string;
}

export interface SafeDataHealthResponse {
  readonly status: "ok";
  readonly pid: number;
  readonly version: string;
  readonly started_at: string;
  readonly role: "panel" | "bridge";
  readonly datasets?: number;
  readonly stagings?: number;
  readonly exports?: number;
  readonly browse_views?: number;
}

export interface SafeDataConnectionSummary {
  readonly name: string;
  readonly dialect: string;
  readonly hasWriteCredential: boolean;
  readonly host?: string | null;
  readonly port?: number | null;
  readonly database?: string | null;
  readonly user?: string | null;
  readonly sqlitePath?: string | null;
  readonly hasPassword?: boolean;
  readonly writeUser?: string | null;
  readonly hasWritePassword?: boolean;
  readonly maxRowsBrowse?: number;
  readonly queryTimeoutSeconds?: number;
}

export interface SafeDataConnectionsListResponse {
  readonly connections: ReadonlyArray<SafeDataConnectionSummary>;
}

export type SafeDataConnectionDialect = "mysql" | "postgresql" | "sqlite";

export interface SafeDataConnectionUpsertRequest {
  readonly name: string;
  readonly previousName?: string;
  readonly dialect: SafeDataConnectionDialect;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly sqlitePath?: string;
  readonly writeUser?: string;
  readonly writePassword?: string;
  readonly clearWriteCredential?: boolean;
  readonly maxRowsBrowse?: number;
  readonly queryTimeoutSeconds?: number;
}

export interface SafeDataConnectionUpsertResponse {
  readonly ok: true;
  readonly connection: SafeDataConnectionSummary;
  readonly connections: ReadonlyArray<SafeDataConnectionSummary>;
}

export interface SafeDataConnectionTestRequest {
  readonly existingName?: string | null;
  readonly dialect?: SafeDataConnectionDialect;
  readonly host?: string | null;
  readonly port?: number | null;
  readonly database?: string | null;
  readonly user?: string | null;
  readonly password?: string | null;
  readonly sqlitePath?: string | null;
}

export interface SafeDataConnectionTestResponse {
  readonly ok: boolean;
  readonly dialect?: string;
  readonly tableCount?: number;
  readonly durationMs?: number;
  readonly readOnlyVerified?: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface SafeDataConnectionDeleteResponse {
  readonly ok: true;
  readonly deleted: true;
  readonly name: string;
  readonly connections: ReadonlyArray<SafeDataConnectionSummary>;
}

export interface SafeDataDatasetsListResponse {
  readonly datasets: ReadonlyArray<SafeDataDatasetSummary>;
}

export interface SafeDataWarning {
  readonly code: string;
  readonly message: string;
  readonly sheet?: string;
}

export interface SafeDataSheetMetadata {
  readonly sheetName: string;
  readonly tableName: string;
  readonly rowCount?: number;
  readonly columns?: ReadonlyArray<{
    readonly name: string;
    readonly type?: string;
    readonly sensitive?: boolean;
  }>;
  readonly sensitiveColumns?: ReadonlyArray<{ readonly name: string; readonly kind?: string }>;
}

export interface SafeDataDatasetSummary {
  readonly dataset_id: string;
  readonly datasetId: string;
  readonly filename: string;
  readonly tier: SafeDataTier;
  readonly mode: SafeDataTier;
  readonly sheets: ReadonlyArray<SafeDataSheetMetadata>;
  readonly sensitive_columns: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly allowlist: ReadonlyArray<string>;
  readonly custom_terms: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly total_rows: number;
  readonly totalRows: number;
  readonly formula_warnings: ReadonlyArray<string>;
  readonly audit_record_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly warnings?: ReadonlyArray<SafeDataWarning>;
}

export interface SafeDataPreviewSpan {
  readonly start: number;
  readonly end: number;
  readonly token: string;
  readonly category: string;
  readonly detector: string;
}

export interface SafeDataDatasetPreviewRow {
  readonly rowIndex: number;
  readonly cells: Readonly<Record<string, unknown>>;
  readonly spans: Readonly<Record<string, ReadonlyArray<SafeDataPreviewSpan>>>;
}

export interface SafeDataDatasetPreviewSheet {
  readonly sheetName: string | null;
  readonly tableName: string;
  readonly columns: ReadonlyArray<string>;
  readonly sensitiveColumns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<SafeDataDatasetPreviewRow>;
}

export interface SafeDataDatasetPreviewResponse {
  readonly datasetId: string;
  readonly filename: string;
  readonly tier: SafeDataTier;
  readonly allowlist: ReadonlyArray<string>;
  readonly customTerms: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly sheets: ReadonlyArray<SafeDataDatasetPreviewSheet>;
}

export interface SafeDataDatasetPolicyRequest {
  readonly tier?: SafeDataTier;
  readonly sensitive_columns?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly allowlist?: ReadonlyArray<string>;
  readonly allow?: ReadonlyArray<string>;
  readonly custom_terms?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export interface SafeDataDatasetPolicyResponse extends SafeDataDatasetSummary {
  readonly ok: true;
}

export interface SafeDataDatasetDeleteResponse {
  readonly ok: true;
  readonly deleted: true;
  readonly datasetId: string;
}

export type SafeDataAuditSource = "mysql" | "pg" | "xlsx" | "intercept";
export type SafeDataAuditStatus =
  | "masked"
  | "export_ready"
  | "pending_review"
  | "committed"
  | "discarded"
  | "intercepted"
  | "failed"
  | "browsed";

export interface SafeDataFlowStep {
  readonly step: number;
  readonly label: string;
  readonly detail: string;
  readonly status: "done" | "pending" | "blocked" | "skipped";
}

export interface SafeDataAuditDetectionEntry {
  readonly token: string;
  readonly category: string;
  readonly detector: string;
  readonly locations: ReadonlyArray<Readonly<Record<string, string | number | null>>>;
  readonly count: number;
  readonly allowed: boolean;
}

export interface SafeDataAuditRecord {
  readonly record_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly source: SafeDataAuditSource;
  readonly dataset_id: string | null;
  readonly connection_id: string | null;
  readonly staging_id: string | null;
  readonly export_id: string | null;
  readonly browse_id: string | null;
  readonly target_name: string;
  readonly agent: string;
  readonly policy_version: string;
  readonly tier: SafeDataTier;
  readonly status: SafeDataAuditStatus;
  readonly summary: string;
  readonly steps: ReadonlyArray<SafeDataFlowStep>;
  readonly total_masked_count: number;
  readonly category_counts: Readonly<Record<string, number>>;
  readonly detections: ReadonlyArray<SafeDataAuditDetectionEntry>;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface SafeDataRecordsListResponse {
  readonly records: ReadonlyArray<SafeDataAuditRecord>;
  readonly total: number;
  readonly source: string;
}

export interface SafeDataStagingSummary {
  readonly staging_id: string;
  readonly dataset_id: string;
  readonly staging_hash: string;
  readonly commit_id: string;
  readonly target_connection: string;
  readonly target_table: string;
  readonly write_mode: "insert" | "upsert";
  readonly status: "pending_review" | "committing" | "committed" | "discarded" | "failed";
  readonly stats: Readonly<Record<string, unknown>>;
  readonly sdc_error_clusters: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly commit_result: Readonly<Record<string, unknown>> | null;
  readonly audit_record_id: string | null;
  readonly created_at: string;
  readonly committed_at: string | null;
}

export interface SafeDataRecordDetailResponse extends SafeDataAuditRecord {
  readonly diffBlocks: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly prevRecordId: string | null;
  readonly nextRecordId: string | null;
  readonly staging: SafeDataStagingSummary | null;
  readonly memoryOnlyNotice: string;
}

export interface SafeDataRecordRevealRequest {
  readonly token: string;
}

export interface SafeDataRecordRevealResponse {
  readonly available: boolean;
  readonly token: string;
  readonly kind: string | null;
  readonly plaintext: string | null;
  readonly reason: "expired_or_restarted" | null;
}

export interface SafeDataRecordAllowRequest {
  readonly token: string;
  readonly allowed?: boolean;
}

export interface SafeDataRecordAllowResponse {
  readonly ok: true;
  readonly record: SafeDataAuditRecord;
}

export interface SafeDataInterceptRecordRequest {
  readonly filename: string;
  readonly reason?: string;
  readonly surface?: string;
  readonly agent?: string;
}

export interface SafeDataInterceptRecordResponse {
  readonly ok: true;
  readonly record: SafeDataAuditRecord;
}

export interface SafeDataStagingDiffRow {
  readonly index: number;
  readonly operation: "INSERT" | "UPSERT";
  readonly stagedRow: Readonly<Record<string, unknown>>;
  readonly rawRow?: Readonly<Record<string, unknown>>;
}

export interface SafeDataStagingDiffResponse extends SafeDataStagingSummary {
  readonly stagingId: string;
  readonly stagingHash: string;
  readonly commitId: string;
  readonly columns: ReadonlyArray<string>;
  readonly totalRows: number;
  readonly offset: number;
  readonly limit: number;
  readonly rows: ReadonlyArray<SafeDataStagingDiffRow>;
}

export interface SafeDataStagingApproveCommitRequest {
  readonly staging_hash: string;
  readonly commit_id?: string;
}

export interface SafeDataStagingApproveCommitResponse {
  readonly ok: true;
  readonly commitId: string;
  readonly stagingId: string;
  readonly stagingHash: string;
  readonly rowsAffected: number;
  readonly committedAt?: string;
  readonly alreadyCommitted?: boolean;
}

export interface SafeDataStagingDiscardResponse {
  readonly ok: true;
  readonly stagingId: string;
  readonly status: "discarded";
}

export interface SafeDataExportTicketResponse {
  readonly exportId: string;
  readonly ticket: string;
  readonly expiresInSeconds: number;
}

export interface SafeDataBrowseViewJsonResponse {
  readonly browseId: string;
  readonly connection: string;
  readonly sql: string;
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
  readonly rowCount: number;
  readonly durationMs: number;
  readonly createdAt: string;
}
