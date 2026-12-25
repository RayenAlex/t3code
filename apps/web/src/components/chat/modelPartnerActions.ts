import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { modelPartnerBindingsEqual } from "@t3tools/shared/model";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ModelPartnerPresetId,
  type ModelPartnerControlState,
  type ModelPartnerGetControlResult,
  type ModelPartnerInterventionAction,
  type ModelPartnerPreset,
  type ModelPartnerReportSummaryResult,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type Msg, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { connectionAtomRuntime } from "../../connection/runtime";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import {
  createModelPartnerChangeTracker,
  type ModelPartnerPresetDraft,
} from "./modelPartner.logic";
import { toastManager } from "../ui/toast";

export type ModelPartnerTarget =
  | {
      readonly kind: "draft";
      readonly environmentId: EnvironmentId;
      readonly draftTarget: ComposerThreadTarget;
    }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    };

// A change outlives the composer that asked for it, so the next one is judged against the latest ask.
const partnerChanges = createModelPartnerChangeTracker();

/**
 * Binds a partner to a draft or to an existing thread. A draft also takes `undefined`, to follow
 * the default again. On a thread the server keeps the binding, so a save that fails is reported.
 */
export function setModelPartnerOnTarget(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly target: ModelPartnerTarget;
  readonly modelPartner: ThreadModelPartnerBinding | null | undefined;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { target, modelPartner } = input;
  if (target.kind === "draft") {
    useComposerDraftStore.getState().setModelPartner(target.draftTarget, modelPartner);
    return Promise.resolve();
  }
  if (modelPartner === undefined) return Promise.resolve();
  const current =
    input.registry.get(environmentThreadShells.threadShellAtom(target))?.source.modelPartner ??
    null;
  // The server treats an unchanged binding as a no-op. A change still on its way counts as made,
  // or a quick switch back to solo would be dropped and leave the thread on the first pick.
  if (modelPartnerBindingsEqual(modelPartner, partnerChanges.desired(target, current))) {
    return Promise.resolve();
  }
  const answered = partnerChanges.begin(target, modelPartner, current);
  return runAtomCommand(
    input.registry,
    threadEnvironment.setModelPartner,
    {
      environmentId: target.environmentId,
      input: { threadId: target.threadId, modelPartner },
    },
    { label: "change model partner", reportFailure: false },
  ).then((result) => {
    answered(result._tag === "Success");
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: input.resolve(msg("Could not change model partner")),
      description: thrownErrorMessage(squashAtomCommandFailure(result), input.resolve),
    });
  });
}

type PartnerSettings = Pick<ServerSettings, "modelPartners" | "defaultModelPartnerId">;
type PartnerSettingsPatch = Pick<ServerSettingsPatch, "modelPartners" | "defaultModelPartnerId">;

/** What the server answered a change with, until the loaded settings show it or have moved past it. */
interface Unmirrored {
  /** Each older state that may still arrive as a delayed push before `latest` lands. */
  older: ReadonlyArray<PartnerSettings>;
  latest: PartnerSettings;
  /** The exact snapshot reference held by the atom when this entry was recorded or last observed. */
  loadedRef: ServerSettings;
  unsubscribe: () => void;
}

// By registry: each holds its own loaded settings for the same environment.
const writeTails = new WeakMap<AtomRegistry.AtomRegistry, Map<EnvironmentId, Promise<void>>>();
const unmirrored = new WeakMap<AtomRegistry.AtomRegistry, Map<EnvironmentId, Unmirrored>>();

function samePartnerSettings(left: PartnerSettings, right: PartnerSettings): boolean {
  return (
    left.defaultModelPartnerId === right.defaultModelPartnerId &&
    Equal.equals(left.modelPartners, right.modelPartners)
  );
}

function clearUnmirrored(
  mirrors: Map<EnvironmentId, Unmirrored>,
  environmentId: EnvironmentId,
): void {
  const pending = mirrors.get(environmentId);
  if (pending === undefined) return;
  mirrors.delete(environmentId);
  pending.unsubscribe();
}

function reconcileUnmirrored(
  mirrors: Map<EnvironmentId, Unmirrored>,
  environmentId: EnvironmentId,
  pending: Unmirrored,
  loaded: ServerSettings | null,
): PartnerSettings | null {
  if (loaded === null) {
    clearUnmirrored(mirrors, environmentId);
    return null;
  }
  if (loaded === pending.loadedRef) return pending.latest;
  // Once the push matching our latest answer lands (or any state outside our older pushes arrives),
  // drop the cached reply immediately so a later external ABA revert cannot resurrect old presets.
  if (
    samePartnerSettings(loaded, pending.latest) ||
    !pending.older.some((seen) => samePartnerSettings(seen, loaded))
  ) {
    clearUnmirrored(mirrors, environmentId);
    return loaded;
  }
  pending.loadedRef = loaded;
  return pending.latest;
}

/** Runs `change` once the changes already asked for in this environment have settled. */
function afterEarlierChanges<A>(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  change: () => Promise<A>,
): Promise<A> {
  const tails = writeTails.get(registry) ?? new Map<EnvironmentId, Promise<void>>();
  writeTails.set(registry, tails);
  // One that failed must not hold back the next.
  const run = (tails.get(environmentId) ?? Promise.resolve()).then(change);
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(environmentId, tail);
  void tail.then(() => {
    if (tails.get(environmentId) === tail) tails.delete(environmentId);
  });
  return run;
}

/** The presets a change starts from, or null until the environment's settings have loaded. */
function currentPartnerSettings(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): PartnerSettings | null {
  const settings = registry.get(serverEnvironment.settingsValueAtom(environmentId));
  const mirrors = unmirrored.get(registry);
  if (settings === null) {
    if (mirrors !== undefined) clearUnmirrored(mirrors, environmentId);
    return null;
  }
  const pending = mirrors?.get(environmentId);
  if (mirrors === undefined || pending === undefined) return settings;
  return reconcileUnmirrored(mirrors, environmentId, pending, settings);
}

function rememberUnmirrored(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  base: PartnerSettings,
  answer: PartnerSettings,
): void {
  const atom = serverEnvironment.settingsValueAtom(environmentId);
  const loaded = registry.get(atom);
  const mirrors = unmirrored.get(registry) ?? new Map<EnvironmentId, Unmirrored>();
  unmirrored.set(registry, mirrors);
  if (loaded === null || samePartnerSettings(loaded, answer)) {
    clearUnmirrored(mirrors, environmentId);
    return;
  }
  const existing = mirrors.get(environmentId);
  if (existing !== undefined) {
    existing.older = [...existing.older, base];
    existing.latest = answer;
    existing.loadedRef = loaded;
    return;
  }
  const entry: Unmirrored = {
    older: [base],
    latest: answer,
    loadedRef: loaded,
    unsubscribe: () => {},
  };
  mirrors.set(environmentId, entry);
  const unsubscribe = registry.subscribe(atom, (next) => {
    if (mirrors.get(environmentId) !== entry) return;
    reconcileUnmirrored(mirrors, environmentId, entry, next);
  });
  if (mirrors.get(environmentId) === entry) {
    entry.unsubscribe = unsubscribe;
  } else {
    unsubscribe();
  }
}

type PartnerChangeResult = PartnerSettingsPatch | { readonly error: string | Msg };

/**
 * Changes the environment's presets once the changes already asked for there have settled, and
 * resolves with what the server then held, or says why it could not and rejects.
 */
function writeModelPartners(
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly environmentId: EnvironmentId;
    /** Names the change that failed, as the toast's title. */
    readonly failureTitle: string | Msg;
    readonly resolve: MessageResolver;
  },
  options: { readonly label: string; readonly reportFailure: false },
  change: (settings: PartnerSettings) => PartnerChangeResult,
): Promise<PartnerSettings> {
  const { registry, environmentId } = input;
  return afterEarlierChanges(registry, environmentId, () => {
    // Read here, not when asked: a change settled since may have replaced the presets.
    const base = currentPartnerSettings(registry, environmentId);
    if (base === null) {
      toastManager.add({
        type: "error",
        title: input.resolve(input.failureTitle),
        description: input.resolve(msg("This environment's settings have not loaded yet.")),
      });
      return Promise.reject(new Error("Model partner settings are not loaded"));
    }
    const nextPatch = change(base);
    if ("error" in nextPatch) {
      const description = input.resolve(nextPatch.error);
      toastManager.add({
        type: "error",
        title: input.resolve(input.failureTitle),
        description,
      });
      return Promise.reject(new Error(description));
    }
    const atom = serverEnvironment.settingsValueAtom(environmentId);
    const loadedBeforeSend = registry.get(atom);
    const seenDuringSend: Array<ServerSettings | null> = [];
    let lastObserved = loadedBeforeSend;
    const stopObserving = registry.subscribe(atom, (next) => {
      if (next === lastObserved) return;
      lastObserved = next;
      seenDuringSend.push(next);
    });
    const expectedOlder = unmirrored.get(registry)?.get(environmentId)?.older ?? [];
    return runAtomCommand(
      registry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: nextPatch } },
      options,
    )
      .then((result) => {
        stopObserving();
        if (result._tag === "Success") {
          const answer: PartnerSettings = {
            modelPartners: result.value.modelPartners,
            defaultModelPartnerId: result.value.defaultModelPartnerId,
          };
          const answerAlreadyMirroredOrSuperseded = seenDuringSend.some(
            (snapshot) =>
              snapshot === null ||
              samePartnerSettings(snapshot, answer) ||
              (!samePartnerSettings(snapshot, base) &&
                !expectedOlder.some((older) => samePartnerSettings(older, snapshot))),
          );
          if (answerAlreadyMirroredOrSuperseded) {
            const mirrors = unmirrored.get(registry);
            if (mirrors !== undefined) clearUnmirrored(mirrors, environmentId);
          } else {
            rememberUnmirrored(registry, environmentId, base, answer);
          }
          return answer;
        }
        const error = squashAtomCommandFailure(result);
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add({
            type: "error",
            title: input.resolve(input.failureTitle),
            description: thrownErrorMessage(error, input.resolve),
          });
        }
        return Promise.reject(error);
      })
      .finally(stopObserving);
  });
}

/** Adds a preset, or replaces `previous` with the edited one, and resolves with what was saved. */
export function saveModelPartnerPreset(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  /** The preset being edited; null adds a new one. */
  readonly previous: ModelPartnerPreset | null;
  readonly draft: ModelPartnerPresetDraft;
  readonly resolve: MessageResolver;
}): Promise<ModelPartnerPreset> {
  const { previous } = input;
  const saved: ModelPartnerPreset = {
    ...input.draft,
    id: previous?.id ?? ModelPartnerPresetId.make(`partner-${randomUUID()}`),
    ...(previous?.lastUsedAt === undefined ? {} : { lastUsedAt: previous.lastUsedAt }),
  };
  return writeModelPartners(
    {
      registry: input.registry,
      environmentId: input.environmentId,
      failureTitle: msg("Model partner not saved"),
      resolve: input.resolve,
    },
    { label: "save model partner", reportFailure: false },
    (settings) => {
      if (previous === null) {
        return { modelPartners: [...settings.modelPartners, saved] };
      }
      if (!settings.modelPartners.some((candidate) => candidate.id === saved.id)) {
        return { error: msg("This model partner was removed before your changes were saved.") };
      }
      return {
        modelPartners: settings.modelPartners.map((candidate) =>
          candidate.id === saved.id ? saved : candidate,
        ),
      };
    },
  ).then(() => saved);
}

/** Removes a preset, and a default that named it, or says why it could not and rejects. */
export function deleteModelPartnerPreset(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly preset: ModelPartnerPreset;
  readonly resolve: MessageResolver;
}): Promise<void> {
  return writeModelPartners(
    {
      registry: input.registry,
      environmentId: input.environmentId,
      failureTitle: msg("Model partner not removed"),
      resolve: input.resolve,
    },
    { label: "remove model partner", reportFailure: false },
    (settings) => ({
      modelPartners: settings.modelPartners.filter((candidate) => candidate.id !== input.preset.id),
      // A default that named it would read as solo; say so instead of leaving a dangling id.
      ...(settings.defaultModelPartnerId === input.preset.id
        ? { defaultModelPartnerId: null }
        : {}),
    }),
  ).then(() => undefined);
}

export const getModelPartnerControlCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "get-model-partner-control",
  tag: WS_METHODS.modelPartnerGetControl,
});

export const interveneModelPartnerCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "intervene-model-partner",
  tag: WS_METHODS.modelPartnerIntervene,
});

/** Reads a thread's partner intervention state; null when it could not be read. */
export function fetchModelPartnerControl(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): Promise<ModelPartnerGetControlResult | null> {
  return runAtomCommand(
    input.registry,
    getModelPartnerControlCommand,
    { environmentId: input.environmentId, input: { threadId: input.threadId } },
    { label: "get model partner control", reportFailure: false },
  ).then((result) => (result._tag === "Success" ? result.value : null));
}

/** Sends one intervention and resolves with the updated control state, or null if it failed. */
export function runModelPartnerIntervention(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly action: ModelPartnerInterventionAction;
  readonly resolve: MessageResolver;
}): Promise<ModelPartnerControlState | null> {
  return runAtomCommand(
    input.registry,
    interveneModelPartnerCommand,
    {
      environmentId: input.environmentId,
      input: { threadId: input.threadId, action: input.action },
    },
    { label: "intervene model partner", reportFailure: false },
  ).then((result) => {
    if (result._tag === "Success") {
      const key = partnerControlCacheKey(input.environmentId, input.threadId);
      bumpControlVersion(key);
      writeCacheOnly(key, result.value.control);
      if (result.value.control.skipReviewCount > 0) {
        const skipCtx = {
          registry: input.registry,
          environmentId: input.environmentId,
          threadId: input.threadId,
        };
        clearSkipRefresh(key);
        scheduleSkipRefreshAfterTick(skipCtx, 3);
      } else {
        clearSkipRefresh(key);
      }
      return result.value.control;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: input.resolve(msg("Could not update partner controls")),
        description: thrownErrorMessage(squashAtomCommandFailure(result), input.resolve),
      });
    }
    return null;
  });
}

type PartnerControlSubscribe = (onStoreChange: () => void) => () => void;
type PartnerControlGetSnapshot = () => ModelPartnerControlState | null;

interface StoreContext {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

const PARTNER_CONTROL_CACHE_MAX_KEYS = 100;
const partnerControlCache = new Map<string, ModelPartnerControlState | null>();
const partnerControlListeners = new Map<string, Set<() => void>>();
const partnerControlInflight = new Map<string, Promise<ModelPartnerControlState | null>>();
const partnerControlVersions = new Map<string, number>();
const skipRefreshTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; left: number }>();
const partnerControlSubscribeFns = new Map<string, PartnerControlSubscribe>();
const partnerControlGetFns = new Map<string, PartnerControlGetSnapshot>();

function partnerControlCacheKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

function trimStoreMaps(key: string): void {
  while (partnerControlCache.size > PARTNER_CONTROL_CACHE_MAX_KEYS) {
    const oldest = partnerControlCache.keys().next().value;
    if (oldest === undefined) break;
    partnerControlCache.delete(oldest);
  }
  for (const fns of [partnerControlSubscribeFns, partnerControlGetFns]) {
    while (fns.size > PARTNER_CONTROL_CACHE_MAX_KEYS) {
      let removed = false;
      for (const k of fns.keys()) {
        const plainKey = k.split(":").slice(0, 2).join(":");
        if (!partnerControlListeners.has(plainKey)) {
          fns.delete(k);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
  }
  if (!partnerControlListeners.has(key)) partnerControlVersions.delete(key);
}

function bumpControlVersion(key: string): number {
  const next = (partnerControlVersions.get(key) ?? 0) + 1;
  partnerControlVersions.set(key, next);
  return next;
}

function writeCacheOnly(key: string, value: ModelPartnerControlState | null): void {
  partnerControlCache.delete(key);
  partnerControlCache.set(key, value);
  trimStoreMaps(key);
  for (const listener of partnerControlListeners.get(key) ?? []) listener();
}

function clearSkipRefresh(key: string): void {
  const existing = skipRefreshTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing.timer);
    skipRefreshTimers.delete(key);
  }
}

function scheduleSkipRefreshAfterTick(ctx: StoreContext, left: number): void {
  const key = partnerControlCacheKey(ctx.environmentId, ctx.threadId);
  if (left <= 0 || (partnerControlListeners.get(key)?.size ?? 0) === 0) return;
  const timer = setTimeout(() => {
    skipRefreshTimers.delete(key);
    if ((partnerControlListeners.get(key)?.size ?? 0) === 0) return;
    void pullControlFromServer(ctx).then((control) => {
      if (control !== null && control.skipReviewCount > 0) {
        scheduleSkipRefreshAfterTick(ctx, left - 1);
      }
    });
  }, 4_000);
  skipRefreshTimers.set(key, { timer, left });
}

function pullControlFromServer(ctx: StoreContext): Promise<ModelPartnerControlState | null> {
  const key = partnerControlCacheKey(ctx.environmentId, ctx.threadId);
  const existing = partnerControlInflight.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const myVersion = bumpControlVersion(key);
  const pending: Promise<ModelPartnerControlState | null> = fetchModelPartnerControl({
    registry: ctx.registry,
    environmentId: ctx.environmentId,
    threadId: ctx.threadId,
  })
    .then((result) => {
      if (partnerControlVersions.get(key) !== myVersion) {
        return partnerControlCache.get(key) ?? null;
      }
      if (result !== null && result.active) {
        writeCacheOnly(key, result.control);
        return result.control;
      }
      writeCacheOnly(key, null);
      return null;
    })
    .finally(() => {
      if (partnerControlInflight.get(key) === pending) {
        partnerControlInflight.delete(key);
      }
    });
  partnerControlInflight.set(key, pending);
  return pending;
}

export function readPartnerControlSnapshot(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ModelPartnerControlState | null {
  if (threadId === null) return null;
  return partnerControlCache.get(partnerControlCacheKey(environmentId, threadId)) ?? null;
}

export function partnerControlSubscriber(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  enabled: boolean,
  turnKey: string | null,
): PartnerControlSubscribe {
  const baseKey = threadId === null ? "none" : partnerControlCacheKey(environmentId, threadId);
  const memoKey = `${baseKey}:${enabled}:${turnKey ?? "none"}`;
  let subscribe = partnerControlSubscribeFns.get(memoKey);
  if (subscribe === undefined) {
    subscribe = (onStoreChange) => {
      if (!enabled || threadId === null) return () => {};
      const listeners = partnerControlListeners.get(baseKey) ?? new Set<() => void>();
      partnerControlListeners.set(baseKey, listeners);
      listeners.add(onStoreChange);
      void pullControlFromServer({ registry, environmentId, threadId }).then((control) => {
        if (control !== null && control.skipReviewCount > 0) {
          scheduleSkipRefreshAfterTick({ registry, environmentId, threadId }, 3);
        }
      });
      return () => {
        listeners.delete(onStoreChange);
        if (listeners.size === 0) {
          partnerControlListeners.delete(baseKey);
          clearSkipRefresh(baseKey);
        }
      };
    };
    partnerControlSubscribeFns.set(memoKey, subscribe);
    trimStoreMaps(baseKey);
  }
  return subscribe;
}

export function partnerControlSnapshotReader(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): PartnerControlGetSnapshot {
  const memoKey = threadId === null ? "none" : partnerControlCacheKey(environmentId, threadId);
  let read = partnerControlGetFns.get(memoKey);
  if (read === undefined) {
    read = () => readPartnerControlSnapshot(environmentId, threadId);
    partnerControlGetFns.set(memoKey, read);
    trimStoreMaps(memoKey);
  }
  return read;
}

export const getModelPartnerReportSummaryCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "get-model-partner-report-summary",
    tag: WS_METHODS.modelPartnerGetReportSummary,
  },
);

export function fetchModelPartnerReportSummary(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly anchorRunId?: RunId;
}): Promise<ModelPartnerReportSummaryResult | null> {
  return runAtomCommand(
    input.registry,
    getModelPartnerReportSummaryCommand,
    {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        ...(input.anchorRunId === undefined ? {} : { anchorRunId: input.anchorRunId }),
      },
    },
    { label: "get model partner report summary", reportFailure: false },
  ).then((result) => (result._tag === "Success" ? result.value : null));
}

type ReportSummarySubscribe = (onStoreChange: () => void) => () => void;
type ReportSummaryGetSnapshot = () => ModelPartnerReportSummaryResult | null;

const REPORT_SUMMARY_CACHE_MAX_KEYS = 50;
const REPORT_SUMMARY_POLL_MS = 8_000;
const reportSummaryCache = new Map<string, ModelPartnerReportSummaryResult | null>();
const reportSummaryListeners = new Map<string, Set<() => void>>();
const reportSummaryInflight = new Map<
  string,
  { readonly seq: number; readonly promise: Promise<ModelPartnerReportSummaryResult | null> }
>();
const reportSummaryLatestSeq = new Map<string, number>();
let reportSummaryNextSeq = 0;
const reportSummaryTimers = new Map<string, ReturnType<typeof setInterval>>();
const reportSummarySubscribeFns = new Map<string, ReportSummarySubscribe>();
const reportSummaryGetFns = new Map<string, ReportSummaryGetSnapshot>();

function reportSummaryCacheKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

function trimReportSummaryStores(): void {
  for (const key of reportSummaryCache.keys()) {
    if (reportSummaryCache.size <= REPORT_SUMMARY_CACHE_MAX_KEYS) break;
    if (!reportSummaryListeners.has(key)) reportSummaryCache.delete(key);
  }
  for (const map of [reportSummarySubscribeFns, reportSummaryGetFns]) {
    for (const key of map.keys()) {
      if (map.size <= REPORT_SUMMARY_CACHE_MAX_KEYS * 2) break;
      if (!reportSummaryListeners.has(key.split(":").slice(0, 2).join(":"))) map.delete(key);
    }
  }
  for (const key of reportSummaryLatestSeq.keys()) {
    if (reportSummaryLatestSeq.size <= REPORT_SUMMARY_CACHE_MAX_KEYS * 2) break;
    if (!reportSummaryListeners.has(key) && !reportSummaryCache.has(key)) {
      reportSummaryLatestSeq.delete(key);
    }
  }
}

function writeReportSummaryCache(key: string, value: ModelPartnerReportSummaryResult | null): void {
  reportSummaryCache.delete(key);
  reportSummaryCache.set(key, value);
  trimReportSummaryStores();
  for (const listener of reportSummaryListeners.get(key) ?? []) listener();
}

function pullReportSummaryFromServer(
  ctx: StoreContext & { readonly anchorRunId: RunId | null },
  forceNew: boolean,
): Promise<ModelPartnerReportSummaryResult | null> {
  const key = reportSummaryCacheKey(ctx.environmentId, ctx.threadId);
  const inflightKey = `${key}:${ctx.anchorRunId ?? "all"}`;
  const existing = reportSummaryInflight.get(inflightKey);
  if (
    !forceNew &&
    existing !== undefined &&
    existing.seq === (reportSummaryLatestSeq.get(key) ?? 0)
  ) {
    return existing.promise;
  }
  reportSummaryNextSeq += 1;
  const seq = reportSummaryNextSeq;
  reportSummaryLatestSeq.set(key, seq);
  const pending: Promise<ModelPartnerReportSummaryResult | null> = fetchModelPartnerReportSummary({
    registry: ctx.registry,
    environmentId: ctx.environmentId,
    threadId: ctx.threadId,
    ...(ctx.anchorRunId === null ? {} : { anchorRunId: ctx.anchorRunId }),
  })
    .then((result) => {
      if (reportSummaryLatestSeq.get(key) === seq) {
        writeReportSummaryCache(key, result);
      }
      return result;
    })
    .finally(() => {
      if (reportSummaryInflight.get(inflightKey)?.promise === pending) {
        reportSummaryInflight.delete(inflightKey);
      }
    });
  reportSummaryInflight.set(inflightKey, { seq, promise: pending });
  return pending;
}

function clearReportSummaryTimer(key: string): void {
  const timer = reportSummaryTimers.get(key);
  if (timer !== undefined) clearInterval(timer);
  reportSummaryTimers.delete(key);
}

export function reportSummarySubscriber(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  enabled: boolean,
  anchorRunId: RunId | null,
): ReportSummarySubscribe {
  const baseKey = threadId === null ? "none" : reportSummaryCacheKey(environmentId, threadId);
  const memoKey = `${baseKey}:${enabled}:${anchorRunId ?? "none"}`;
  let subscribe = reportSummarySubscribeFns.get(memoKey);
  if (subscribe === undefined) {
    subscribe = (onStoreChange) => {
      if (!enabled || threadId === null) return () => {};
      const listeners = reportSummaryListeners.get(baseKey) ?? new Set<() => void>();
      reportSummaryListeners.set(baseKey, listeners);
      listeners.add(onStoreChange);
      const ctx = { registry, environmentId, threadId, anchorRunId };
      void pullReportSummaryFromServer(ctx, true);
      if (!reportSummaryTimers.has(baseKey)) {
        reportSummaryTimers.set(
          baseKey,
          setInterval(() => {
            if ((reportSummaryListeners.get(baseKey)?.size ?? 0) === 0) {
              clearReportSummaryTimer(baseKey);
              return;
            }
            void pullReportSummaryFromServer(ctx, false);
          }, REPORT_SUMMARY_POLL_MS),
        );
      }
      return () => {
        listeners.delete(onStoreChange);
        if (listeners.size === 0) {
          reportSummaryListeners.delete(baseKey);
          clearReportSummaryTimer(baseKey);
        }
      };
    };
    reportSummarySubscribeFns.set(memoKey, subscribe);
    trimReportSummaryStores();
  }
  return subscribe;
}

export function reportSummaryReader(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReportSummaryGetSnapshot {
  const memoKey = threadId === null ? "none" : reportSummaryCacheKey(environmentId, threadId);
  let read = reportSummaryGetFns.get(memoKey);
  if (read === undefined) {
    read = () =>
      threadId === null
        ? null
        : (reportSummaryCache.get(reportSummaryCacheKey(environmentId, threadId)) ?? null);
    reportSummaryGetFns.set(memoKey, read);
    trimReportSummaryStores();
  }
  return read;
}
