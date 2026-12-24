import { formatSafeDatasetHandle, type SafeDataTier } from "@t3tools/contracts/safeData";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { create } from "zustand";

export interface StagedSafeDataset {
  readonly datasetId: string;
  readonly filename: string;
  readonly tier: SafeDataTier;
  readonly totalRows: number;
  readonly maskedCount: number | null;
  readonly auditRecordId: string | null;
  readonly warnings: ReadonlyArray<string>;
}

const EMPTY_DATASETS: ReadonlyArray<StagedSafeDataset> = [];

interface SafeDatasetStoreState {
  readonly datasetsByTargetKey: Readonly<Record<string, ReadonlyArray<StagedSafeDataset>>>;
  readonly recordCountByEnvironmentId: Readonly<Record<string, number>>;
  readonly panelOpen: boolean;
  readonly panelEnvironmentId: EnvironmentId | null;
  readonly initialRecordId: string | null;
  readonly initialDatasetId: string | null;

  readonly addDataset: (targetKey: string, dataset: StagedSafeDataset) => void;
  readonly updateDatasetTier: (targetKey: string, datasetId: string, tier: SafeDataTier) => void;
  readonly removeDataset: (targetKey: string, datasetId: string) => void;
  readonly replaceDatasets: (targetKey: string, datasets: ReadonlyArray<StagedSafeDataset>) => void;
  readonly takeDatasets: (targetKey: string) => ReadonlyArray<StagedSafeDataset>;
  readonly setRecordCount: (environmentId: EnvironmentId, count: number) => void;
  readonly bumpRecordCount: (environmentId: EnvironmentId, delta?: number) => void;
  readonly openRecordsPanel: (input: {
    readonly environmentId: EnvironmentId;
    readonly recordId?: string | null;
    readonly datasetId?: string | null;
  }) => void;
  readonly closeRecordsPanel: () => void;
}

export const useSafeDatasetStore = create<SafeDatasetStoreState>((set, get) => ({
  datasetsByTargetKey: {},
  recordCountByEnvironmentId: {},
  panelOpen: false,
  panelEnvironmentId: null,
  initialRecordId: null,
  initialDatasetId: null,

  addDataset: (targetKey, dataset) =>
    set((state) => {
      const existing = state.datasetsByTargetKey[targetKey] ?? EMPTY_DATASETS;
      const filtered = existing.filter((item) => item.datasetId !== dataset.datasetId);
      return {
        datasetsByTargetKey: {
          ...state.datasetsByTargetKey,
          [targetKey]: [...filtered, dataset],
        },
      };
    }),

  updateDatasetTier: (targetKey, datasetId, tier) =>
    set((state) => {
      const existing = state.datasetsByTargetKey[targetKey];
      if (!existing) return state;
      return {
        datasetsByTargetKey: {
          ...state.datasetsByTargetKey,
          [targetKey]: existing.map((item) =>
            item.datasetId === datasetId ? { ...item, tier } : item,
          ),
        },
      };
    }),

  removeDataset: (targetKey, datasetId) =>
    set((state) => {
      const existing = state.datasetsByTargetKey[targetKey];
      if (!existing) return state;
      const next = existing.filter((item) => item.datasetId !== datasetId);
      if (next.length === 0) {
        const rest = { ...state.datasetsByTargetKey };
        delete rest[targetKey];
        return { datasetsByTargetKey: rest };
      }
      return {
        datasetsByTargetKey: {
          ...state.datasetsByTargetKey,
          [targetKey]: next,
        },
      };
    }),

  replaceDatasets: (targetKey, datasets) =>
    set((state) => {
      if (datasets.length === 0) {
        if (!(targetKey in state.datasetsByTargetKey)) return state;
        const rest = { ...state.datasetsByTargetKey };
        delete rest[targetKey];
        return { datasetsByTargetKey: rest };
      }
      return {
        datasetsByTargetKey: {
          ...state.datasetsByTargetKey,
          [targetKey]: datasets,
        },
      };
    }),

  takeDatasets: (targetKey) => {
    const existing = get().datasetsByTargetKey[targetKey] ?? EMPTY_DATASETS;
    if (existing.length === 0) return EMPTY_DATASETS;
    set((state) => {
      const rest = { ...state.datasetsByTargetKey };
      delete rest[targetKey];
      return { datasetsByTargetKey: rest };
    });
    return existing;
  },

  setRecordCount: (environmentId, count) =>
    set((state) => ({
      recordCountByEnvironmentId: {
        ...state.recordCountByEnvironmentId,
        [environmentId]: Math.max(0, count),
      },
    })),

  bumpRecordCount: (environmentId, delta = 1) =>
    set((state) => ({
      recordCountByEnvironmentId: {
        ...state.recordCountByEnvironmentId,
        [environmentId]: Math.max(
          0,
          (state.recordCountByEnvironmentId[environmentId] ?? 0) + delta,
        ),
      },
    })),

  openRecordsPanel: (input) =>
    set({
      panelOpen: true,
      panelEnvironmentId: input.environmentId,
      initialRecordId: input.recordId ?? null,
      initialDatasetId: input.datasetId ?? null,
    }),

  closeRecordsPanel: () =>
    set({
      panelOpen: false,
      initialRecordId: null,
      initialDatasetId: null,
    }),
}));

export function getStagedSafeDatasets(targetKey: string): ReadonlyArray<StagedSafeDataset> {
  return useSafeDatasetStore.getState().datasetsByTargetKey[targetKey] ?? EMPTY_DATASETS;
}

export function appendSafeDatasetHandlesToPrompt(
  prompt: string,
  datasets: ReadonlyArray<Pick<StagedSafeDataset, "datasetId" | "tier">>,
): string {
  if (datasets.length === 0) return prompt;
  const handles = datasets
    .map((dataset) => formatSafeDatasetHandle(dataset.datasetId, dataset.tier))
    .filter((handle) => !prompt.includes(handle));
  if (handles.length === 0) return prompt;
  const trimmed = prompt.trimEnd();
  if (trimmed.length === 0) {
    return handles.join("\n");
  }
  return `${trimmed}\n\n${handles.join("\n")}`;
}
