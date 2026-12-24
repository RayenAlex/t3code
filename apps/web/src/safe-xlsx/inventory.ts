import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SafeDataConnectionsListResponse,
  SafeDataDatasetsListResponse,
} from "@t3tools/contracts/safeData";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg } from "gt-react";

import { isSafeDataApiError, safeDataApi } from "./api";

export interface SafeDataListFailure {
  readonly message: string;
}

export type SafeDataListState<A> =
  | { readonly _tag: "idle" }
  | { readonly _tag: "loading" }
  | { readonly _tag: "failed"; readonly message: string }
  | { readonly _tag: "ready"; readonly value: A; readonly refreshing: boolean };

export interface SafeDataList<A> {
  readonly state: SafeDataListState<A>;
  readonly refresh: () => void;
}

const toFailure = (error: unknown): SafeDataListFailure => ({
  message: isSafeDataApiError(error)
    ? error.message
    : error instanceof Error && error.message
      ? error.message
      : mSource(msg("Could not read the Safe Data daemon.")),
});

const listAtom = <A>(
  label: string,
  load: (environmentId: EnvironmentId, signal: AbortSignal) => Promise<A>,
) =>
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      Effect.tryPromise({
        try: (signal) => load(environmentId, signal),
        catch: toFailure,
      }),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`${label}:${environmentId}`)),
  );

const idleAtom = <A>(label: string) =>
  Atom.make(AsyncResult.initial<A, SafeDataListFailure>(false)).pipe(Atom.withLabel(label));

function toListState<A>(
  result: AsyncResult.AsyncResult<A, SafeDataListFailure>,
): SafeDataListState<A> {
  if (AsyncResult.isSuccess(result)) {
    return { _tag: "ready", value: result.value, refreshing: result.waiting };
  }
  if (AsyncResult.isFailure(result)) {
    const failure = Option.getOrNull(Cause.findErrorOption(result.cause));
    return { _tag: "failed", message: failure?.message ?? String(Cause.squash(result.cause)) };
  }
  return result.waiting ? { _tag: "loading" } : { _tag: "idle" };
}

const connectionsAtom = listAtom("web:safe-data:connections", (environmentId, signal) =>
  safeDataApi.listConnections(environmentId, signal),
);

const datasetsAtom = listAtom("web:safe-data:datasets", (environmentId, signal) =>
  safeDataApi.listDatasets(environmentId, signal),
);

const IDLE_CONNECTIONS_ATOM = idleAtom<SafeDataConnectionsListResponse>(
  "web:safe-data:connections:idle",
);
const IDLE_DATASETS_ATOM = idleAtom<SafeDataDatasetsListResponse>("web:safe-data:datasets:idle");

type ListAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, SafeDataListFailure>>;

function useSafeDataList<A>(
  enabled: boolean,
  environmentId: EnvironmentId | null,
  family: (environmentId: EnvironmentId) => ListAtom<A>,
  idle: ListAtom<A>,
): SafeDataList<A> {
  const atom = enabled && environmentId !== null ? family(environmentId) : idle;
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return { state: toListState(result), refresh };
}

export function useSafeDataConnections(
  enabled: boolean,
  environmentId: EnvironmentId | null,
): SafeDataList<SafeDataConnectionsListResponse> {
  return useSafeDataList(enabled, environmentId, connectionsAtom, IDLE_CONNECTIONS_ATOM);
}

export function useSafeDataDatasets(
  enabled: boolean,
  environmentId: EnvironmentId | null,
): SafeDataList<SafeDataDatasetsListResponse> {
  return useSafeDataList(enabled, environmentId, datasetsAtom, IDLE_DATASETS_ATOM);
}
