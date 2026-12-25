import { useAtomValue } from "@effect/atom-react";
import { buildModelPartnerInstancesFromProviders } from "@t3tools/client-runtime/state/models";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadModelPartnerBinding } from "@t3tools/contracts/modelPartner";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/presentation";
import { environmentProvidersIgnoringCheckedAtAtom } from "../../state/server";
import { type PartnerEnvironmentState, modelPartnerEnvironmentIds } from "./modelPartner.logic";

type KnownEnvironmentState = Exclude<PartnerEnvironmentState, "unknown">;
type EnvironmentStates = ReadonlyMap<EnvironmentId, KnownEnvironmentState>;

const NO_STATES = Atom.make<EnvironmentStates>(new Map());

// Reads each environment's connection and loaded provider catalog (ignoring checkedAt churn).
const environmentStatesAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const states = new Map<EnvironmentId, KnownEnvironmentState>();
    for (const id of key.split("\u0000")) {
      const environmentId = EnvironmentId.make(id);
      const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
      // No connection to read means this client has no such environment.
      if (phase === undefined) continue;
      if (phase !== "connected") {
        states.set(environmentId, "disconnected");
        continue;
      }
      const providers = get(environmentProvidersIgnoringCheckedAtAtom(environmentId));
      states.set(
        environmentId,
        providers === null
          ? "connected"
          : { status: "connected", instances: buildModelPartnerInstancesFromProviders(providers) },
      );
    }
    return states;
  }).pipe(Atom.withLabel(`web-model-partner:environment-states:${key}`)),
);

/**
 * How the environments partners' roles run in look from this client, for their availability. An
 * environment it does not have reads as unknown, which leaves that role to the server.
 */
export function useModelPartnerEnvironmentStates(
  partners: ReadonlyArray<Pick<
    ThreadModelPartnerBinding,
    "planner" | "implementer" | "reviewer"
  > | null>,
): (environmentId: EnvironmentId) => PartnerEnvironmentState {
  const key = [
    ...new Set(
      partners.flatMap((partner) => (partner === null ? [] : modelPartnerEnvironmentIds(partner))),
    ),
  ]
    .sort()
    .join("\u0000");
  const states = useAtomValue(key === "" ? NO_STATES : environmentStatesAtom(key));
  return (environmentId) => states.get(environmentId) ?? "unknown";
}
