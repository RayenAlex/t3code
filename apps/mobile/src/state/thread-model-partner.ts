import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { modelPartnerBindingsEqual } from "@t3tools/shared/model";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadModelPartnerBinding } from "@t3tools/contracts/modelPartner";

import * as Dialog from "../components/ui/Dialog";
import { type M, msg } from "gt-react-native";
import { appAtomRegistry } from "./atom-registry";
import { createModelPartnerChangeTracker } from "../features/threads/modelPartner.logic";
import { environmentThreadShells, threadEnvironment } from "./threads";

// A change outlives the screen that asked for it, so the next one is judged against the latest ask.
const partnerChanges = createModelPartnerChangeTracker();

/**
 * Binds an existing thread to a partner, so its next turns run it. Null leaves it solo. On a
 * thread the server keeps the binding, so a change that fails is reported.
 */
export function selectThreadModelPartner(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  },
  modelPartner: ThreadModelPartnerBinding | null,
  m: M,
): void {
  const current =
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))?.source.modelPartner ?? null;
  // The server treats an unchanged binding as a no-op and answers with no event. A change still on
  // its way counts as made, or a quick switch back to solo would be dropped.
  if (modelPartnerBindingsEqual(modelPartner, partnerChanges.desired(ref, current))) return;
  const answered = partnerChanges.begin(ref, modelPartner, current);
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setModelPartner,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, modelPartner } },
    { label: "change model partner", reportFailure: true, reportDefect: true },
  ).then((result) => {
    answered(result._tag === "Success");
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    Dialog.alert(
      m(msg("Could not change model partner")),
      m(
        msg`This partner was not saved. ${{ detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")) }}`,
      ),
    );
  });
}
