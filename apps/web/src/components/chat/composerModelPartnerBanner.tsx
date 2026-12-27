import { msg } from "gt-react";
import { HandshakeIcon } from "lucide-react";

import type { MessageResolver } from "~/i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ComposerModelPartner } from "./useComposerModelPartner";

const NO_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

/** What the strip and the pet say of a partner in use that cannot run here. */
export function modelPartnerUnavailableWarning(
  partner: ComposerModelPartner,
  resolve: MessageResolver,
): string | null {
  if (partner.activePartner === null || partner.availability.status !== "unavailable") return null;
  return resolve(
    msg`${{ partner: partner.activePartner.name }} is missing ${{ models: partner.unavailableModels ?? "" }}. You can still chat with the lead model.`,
  );
}

/**
 * The partner notices above the composer. A partner in use names itself and clears to solo in one
 * step. One whose roles are unavailable warns without blocking sends to the lead model.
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
        variant: "warning",
        icon: <HandshakeIcon />,
        title: resolve(msg("Model partner role unavailable")),
        description: modelPartnerUnavailableWarning(partner, resolve),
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
