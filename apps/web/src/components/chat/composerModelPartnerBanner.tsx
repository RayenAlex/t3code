import { msg } from "gt-react";
import { HandshakeIcon } from "lucide-react";

import type { MessageResolver } from "~/i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ComposerModelPartner } from "./useComposerModelPartner";

const NO_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

/**
 * The partner notices above the composer. A partner in use names itself and clears to solo in one
 * step. One whose models are off is an error that holds the send, since falling back to another
 * model would spend the turn on work the user did not ask for.
 */
export function composerModelPartnerBannerItems(
  partner: ComposerModelPartner,
  resolve: MessageResolver,
): ReadonlyArray<ComposerBannerStackItem> {
  const active = partner.activePartner;
  const activeSummary = partner.activeSummary;
  if (!partner.enabled || active === null || activeSummary === null) return NO_ITEMS;
  const switchToSolo = () => partner.selectPartner(null);
  if (partner.availability.status === "unavailable") {
    return [
      {
        id: "model-partner-unavailable",
        variant: "error",
        icon: <HandshakeIcon />,
        title: resolve(msg("Model partner unavailable")),
        description: resolve(
          msg`${{ partner: active.name }} needs ${{ models: partner.unavailableModels ?? "" }}. Sending is paused until you switch to solo.`,
        ),
        actions: (
          <Button size="xs" variant="ghost" onClick={switchToSolo}>
            {resolve(msg("Switch to solo"))}
          </Button>
        ),
      },
    ];
  }
  return [
    {
      id: "model-partner-active",
      variant: "default",
      icon: <HandshakeIcon />,
      title: resolve(msg`Partner: ${{ partner: activeSummary }}`),
      dismissLabel: resolve(msg("Switch to solo")),
      onDismiss: switchToSolo,
    },
  ];
}
