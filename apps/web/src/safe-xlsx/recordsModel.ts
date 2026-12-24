import type {
  SafeDataAuditDetectionEntry,
  SafeDataAuditRecord,
  SafeDataAuditSource,
  SafeDataAuditStatus,
  SafeDataDatasetPreviewResponse,
  SafeDataRecordDetailResponse,
  SafeDataRecordRevealResponse,
} from "@t3tools/contracts/safeData";
import { msg, type Msg } from "gt-react";

export type SafeDataSourceFilter = "all" | "db" | "xlsx";
export type SafeDataDetailViewMode = "orig" | "masked" | "split";

const PLACEHOLDER_TOKEN_GLOBAL_RE = /(\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{12}\}\})/g;
const PLACEHOLDER_TOKEN_EXACT_RE = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{12}\}\}$/;

export type TextSegment =
  | { readonly kind: "text"; readonly text: string; readonly key: string }
  | { readonly kind: "token"; readonly token: string; readonly key: string };

export function splitMaskedTextIntoSegments(text: string): ReadonlyArray<TextSegment> {
  if (!text) return [];
  const parts = text.split(PLACEHOLDER_TOKEN_GLOBAL_RE);
  const segments: TextSegment[] = [];
  let offset = 0;
  for (const part of parts) {
    if (!part) continue;
    const key = `${offset}:${part.slice(0, 24)}`;
    offset += part.length;
    if (PLACEHOLDER_TOKEN_EXACT_RE.test(part)) {
      segments.push({ kind: "token", token: part, key });
    } else {
      segments.push({ kind: "text", text: part, key });
    }
  }
  return segments;
}

function dotMaskPlaceholder(category: string): string {
  switch (category.toUpperCase()) {
    case "PHONE":
      return "138••••••••";
    case "ID_CARD":
      return "3101••••••••••••";
    case "ACCOUNT":
      return "6222••••••••••";
    case "AMOUNT":
      return "•••";
    case "EMAIL":
      return "•••@•••";
    case "SECRET":
      return "sk-••••••••";
    default:
      return "•••••";
  }
}

export function categoryDotColorClass(category: string): string {
  switch (category.toUpperCase()) {
    case "ORG":
    case "ORG_ALIAS":
      return "bg-primary";
    case "PERSON":
    case "NAME":
      return "bg-info";
    case "PHONE":
    case "ID_CARD":
    case "ACCOUNT":
    case "EMAIL":
      return "bg-warning";
    case "AMOUNT":
    case "SALARY":
    case "SECRET":
      return "bg-error";
    default:
      return "bg-success";
  }
}

export function sourceBadgeLabel(source: SafeDataAuditSource): string {
  switch (source) {
    case "mysql":
      return "MySQL";
    case "pg":
      return "PG";
    case "xlsx":
      return "XLSX";
    case "intercept":
      return "BLOCK";
  }
}

export function sourceBadgeTone(source: SafeDataAuditSource): "db" | "xlsx" | "block" {
  switch (source) {
    case "mysql":
    case "pg":
      return "db";
    case "xlsx":
      return "xlsx";
    case "intercept":
      return "block";
  }
}

export const RECORD_STATUS_LABELS: Record<SafeDataAuditStatus, string | Msg> = {
  masked: msg("Masked"),
  export_ready: msg("Ready to download"),
  pending_review: msg("Pending approval"),
  committed: msg("Committed"),
  discarded: msg("Discarded"),
  intercepted: msg("Blocked"),
  failed: msg("Failed"),
  browsed: msg("Local view"),
};

export function recordStatusTone(status: SafeDataAuditStatus): "ok" | "warn" | "muted" | "error" {
  switch (status) {
    case "masked":
    case "export_ready":
    case "committed":
    case "browsed":
      return "ok";
    case "pending_review":
      return "warn";
    case "failed":
      return "error";
    case "discarded":
    case "intercepted":
      return "muted";
  }
}

export function matchesRecordFilter(
  record: SafeDataAuditRecord,
  sourceFilter: SafeDataSourceFilter,
  query: string,
): boolean {
  if (sourceFilter === "db" && record.source !== "mysql" && record.source !== "pg") {
    return false;
  }
  if (sourceFilter === "xlsx" && record.source !== "xlsx" && record.source !== "intercept") {
    return false;
  }
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    record.target_name,
    record.summary,
    record.agent,
    record.record_id,
    record.dataset_id ?? "",
    record.connection_id ?? "",
    ...Object.keys(record.category_counts),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export function formatRecordLocations(
  locations: ReadonlyArray<Readonly<Record<string, string | number | null>>>,
): string {
  if (locations.length === 0) return "-";
  const formatted = locations.slice(0, 3).map((loc) => {
    const sheet = loc.sheet ? `${String(loc.sheet)}.` : "";
    const table = loc.table ? `${String(loc.table)}.` : "";
    const row = loc.row !== undefined && loc.row !== null ? `row[${String(loc.row)}]` : "";
    const col = loc.col ?? loc.column ?? loc.field;
    const colText = col !== undefined && col !== null ? String(col) : "";
    const joined = [sheet + table + row, colText].filter(Boolean).join(".");
    return joined || "-";
  });
  return locations.length > 3 ? `${formatted.join(", ")} …` : formatted.join(", ");
}

export interface NormalizedDiffField {
  readonly column: string;
  readonly token: string;
  readonly masked: string;
}

export interface NormalizedDiffBlock {
  readonly title: string;
  readonly subtitle: string;
  readonly fields: ReadonlyArray<NormalizedDiffField>;
}

export function normalizeDiffBlocks(
  detail: SafeDataRecordDetailResponse,
  preview: SafeDataDatasetPreviewResponse | null,
): ReadonlyArray<NormalizedDiffBlock> {
  const blocks: NormalizedDiffBlock[] = [];

  for (const rawBlock of detail.diffBlocks) {
    if (typeof rawBlock !== "object" || rawBlock === null) continue;
    const rowLabel =
      rawBlock.row !== undefined && rawBlock.row !== null
        ? `row[${String(rawBlock.row)}]`
        : typeof rawBlock.loc === "string"
          ? rawBlock.loc
          : detail.target_name;
    const sheetLabel = typeof rawBlock.sheet === "string" ? rawBlock.sheet : detail.target_name;
    const rawFields = Array.isArray(rawBlock.fields) ? rawBlock.fields : [];
    const fields: NormalizedDiffField[] = [];
    for (const rawField of rawFields) {
      if (typeof rawField !== "object" || rawField === null) continue;
      const fieldObj = rawField as Record<string, unknown>;
      const column = typeof fieldObj.column === "string" ? fieldObj.column : "field";
      const token = typeof fieldObj.token === "string" ? fieldObj.token : "";
      const masked = typeof fieldObj.masked === "string" ? fieldObj.masked : token;
      fields.push({ column, token, masked });
    }
    if (fields.length > 0) {
      blocks.push({
        title: sheetLabel,
        subtitle: rowLabel,
        fields,
      });
    }
  }

  if (blocks.length === 0 && preview) {
    for (const sheet of preview.sheets) {
      for (const row of sheet.rows.slice(0, 10)) {
        const fields: NormalizedDiffField[] = [];
        for (const [column, spans] of Object.entries(row.spans)) {
          if (spans.length === 0) continue;
          const cellVal = row.cells[column];
          const masked = typeof cellVal === "string" ? cellVal : String(cellVal ?? "");
          const token = spans[0]?.token ?? "";
          fields.push({ column, token, masked });
        }
        if (fields.length > 0) {
          blocks.push({
            title: sheet.sheetName ?? sheet.tableName,
            subtitle: `row[${row.rowIndex}]`,
            fields,
          });
        }
      }
    }
  }

  return blocks;
}

export function resolveDetectionDisplayText(input: {
  readonly detection: SafeDataAuditDetectionEntry;
  readonly revealed: SafeDataRecordRevealResponse | undefined;
  readonly isFocused: boolean;
  readonly expiredLabel: string;
  readonly releasedLabel: string;
}): {
  readonly text: string;
  readonly expired: boolean;
} {
  if (input.detection.allowed) {
    return {
      text:
        input.revealed?.available && input.revealed.plaintext
          ? input.revealed.plaintext
          : input.releasedLabel,
      expired: false,
    };
  }
  if (input.revealed) {
    if (input.revealed.available && input.revealed.plaintext !== null) {
      return { text: input.revealed.plaintext, expired: false };
    }
    return { text: input.expiredLabel, expired: true };
  }
  return {
    text: input.isFocused
      ? dotMaskPlaceholder(input.detection.category)
      : dotMaskPlaceholder(input.detection.category),
    expired: false,
  };
}
