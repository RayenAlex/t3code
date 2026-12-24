import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadModelPartnerBinding } from "@t3tools/contracts/modelPartner";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "../../state/environments.ts";
import { type PartnerEnvironmentState, modelPartnerEnvironmentIds } from "./modelPartner.logic.ts";

type KnownEnvironmentState = Exclude<PartnerEnvironmentState, "unknown">;
type EnvironmentStates = ReadonlyMap<EnvironmentId, KnownEnvironmentState>;

const NO_STATES = Atom.make<EnvironmentStates>(new Map());

// It reads each environment's connection alone, so a config change there does not re-render the composer.
const environmentStatesAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const states = new Map<EnvironmentId, KnownEnvironmentState>();
    for (const id of key.split("\u0000")) {
      const environmentId = EnvironmentId.make(id);
      const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
      // No connection to read means this client has no such environment.
      if (phase === undefined) continue;
      states.set(environmentId, phase === "connected" ? "connected" : "disconnected");
    }
    return states;
  }).pipe(Atom.withLabel(`nitro-model-partner:environment-states:${key}`)),
);

/**
 * How the environments partners' roles run in look from this client, for their availability. An
 * environment it does not have reads as unknown, which leaves that role to the server.
 */
export function useModelPartnerEnvironmentStates(
  partners: ReadonlyArray<Pick<ThreadModelPartnerBinding, "implementer" | "reviewer"> | null>,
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
