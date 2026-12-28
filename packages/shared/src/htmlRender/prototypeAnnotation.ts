import {
  PROTOTYPE_INSPECT_METHOD,
  PROTOTYPE_INSPECT_RESULT_METHOD,
  PROTOTYPE_PAGE_STATE_METHOD,
  PROTOTYPE_REPORT_STATE_METHOD,
} from "./protocol.ts";

export interface AnnotationContext {
  readonly stateKey: string;
  readonly stateLabel: string;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly selector?: string;
  readonly tag?: string;
  readonly sectionTitle?: string;
  readonly targetText?: string;
}

export interface PrototypePageState {
  readonly stateKey: string;
  readonly stateLabel: string;
  readonly hash: string;
  readonly pageWidth: number;
  readonly pageHeight: number;
}

export interface PrototypeInspectDetail {
  readonly selector: string;
  readonly tag: string;
  readonly sectionTitle: string;
  readonly text: string;
}

export interface PrototypeInspectResult {
  readonly requestId: string;
  readonly state: PrototypePageState;
  readonly detail: PrototypeInspectDetail;
}

export interface PrototypeInspectPoint {
  readonly x: number;
  readonly y: number;
}

export interface InspectLedger {
  readonly register: (id: string) => void;
  readonly consume: (id: string) => boolean;
  readonly clear: () => void;
}

export const HTML_RENDER_ANNOTATION_PARAM = "t3-proto-annotate";

const INSPECT_LEDGER_LIMIT = 32;
const STATE_KEY_MAX_LENGTH = 400;
const STATE_LABEL_MAX_LENGTH = 150;
const HASH_MAX_LENGTH = 200;
const SELECTOR_MAX_LENGTH = 180;
const TEXT_MAX_LENGTH = 200;
const TARGET_TEXT_MAX_LENGTH = 220;
const REQUEST_ID_MAX_LENGTH = 80;

export function createInspectLedger(limit: number = INSPECT_LEDGER_LIMIT): InspectLedger {
  const capacity = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : INSPECT_LEDGER_LIMIT;
  const pending = new Set<string>();
  return {
    register: (id) => {
      pending.delete(id);
      pending.add(id);
      if (pending.size > capacity) {
        const oldest = pending.values().next();
        if (!oldest.done) pending.delete(oldest.value);
      }
    },
    consume: (id) => pending.delete(id),
    clear: () => pending.clear(),
  };
}

const clip = (value: unknown, max: number): string | undefined =>
  typeof value === "string" ? value.slice(0, max) : undefined;

const measure = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function readParams(data: unknown, method: string): Record<string, unknown> | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method: name, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || name !== method) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  return params as Record<string, unknown>;
}

function readPageState(value: unknown): PrototypePageState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { stateKey, stateLabel, hash, pageWidth, pageHeight } = value as Record<string, unknown>;
  const key = clip(stateKey, STATE_KEY_MAX_LENGTH);
  const label = clip(stateLabel, STATE_LABEL_MAX_LENGTH);
  const fragment = clip(hash, HASH_MAX_LENGTH);
  const width = measure(pageWidth);
  const height = measure(pageHeight);
  if (key === undefined || label === undefined || fragment === undefined) return undefined;
  if (width === undefined || height === undefined) return undefined;
  return { stateKey: key, stateLabel: label, hash: fragment, pageWidth: width, pageHeight: height };
}

export function readPrototypePageState(data: unknown): PrototypePageState | undefined {
  const params = readParams(data, PROTOTYPE_PAGE_STATE_METHOD);
  return params === undefined ? undefined : readPageState(params.state);
}

export function readPrototypeInspectResult(data: unknown): PrototypeInspectResult | undefined {
  const params = readParams(data, PROTOTYPE_INSPECT_RESULT_METHOD);
  if (params === undefined) return undefined;
  const { requestId, state, detail } = params;
  if (
    typeof requestId !== "string" ||
    requestId.length === 0 ||
    requestId.length > REQUEST_ID_MAX_LENGTH
  ) {
    return undefined;
  }
  const pageState = readPageState(state);
  if (pageState === undefined) return undefined;
  const fields =
    typeof detail === "object" && detail !== null ? (detail as Record<string, unknown>) : {};
  return {
    requestId,
    state: pageState,
    detail: {
      selector: clip(fields.selector, SELECTOR_MAX_LENGTH) ?? "",
      tag: clip(fields.tag, TEXT_MAX_LENGTH) ?? "",
      sectionTitle: clip(fields.sectionTitle, STATE_LABEL_MAX_LENGTH) ?? "",
      text: clip(fields.text, TARGET_TEXT_MAX_LENGTH) ?? "",
    },
  };
}

export function prototypeInspectRequestMessage(
  requestId: string,
  box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  point?: PrototypeInspectPoint | undefined,
  pageSize?: { readonly width: number; readonly height: number } | undefined,
) {
  return {
    jsonrpc: "2.0",
    method: PROTOTYPE_INSPECT_METHOD,
    params: {
      requestId,
      box,
      ...(point === undefined ? {} : { point: { x: point.x, y: point.y } }),
      ...(pageSize === undefined
        ? {}
        : { pageSize: { width: pageSize.width, height: pageSize.height } }),
    },
  } as const;
}

export function prototypeReportStateMessage() {
  return { jsonrpc: "2.0", method: PROTOTYPE_REPORT_STATE_METHOD } as const;
}

export function withHtmlRenderAnnotation(src: string): string {
  if (/^(?:about|blob|data):/i.test(src)) return src;
  const hashAt = src.indexOf("#");
  const base = hashAt === -1 ? src : src.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : src.slice(hashAt);
  return `${base}${base.includes("?") ? "&" : "?"}${HTML_RENDER_ANNOTATION_PARAM}=1${hash}`;
}
