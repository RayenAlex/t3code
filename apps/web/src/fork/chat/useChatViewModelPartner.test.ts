import { RunId } from "@t3tools/contracts/baseSchemas";
import { emptyModelPartnerControlState } from "@t3tools/contracts/modelPartner";
import { expect, it } from "vite-plus/test";

import {
  NO_TURN_PARTNER_STATE,
  type TurnModelPartnerState,
} from "~/components/chat/turnModelPartner.logic";
import type { ModelPartnerCatalog } from "~/components/chat/modelPartner.logic";
import type { ModelPartnerAvailability } from "@t3tools/shared/model";

import { resolveTurnPartnerOffer, type TurnPartnerOfferInput } from "./useChatViewModelPartner";

const reviewer = {
  kind: "model",
  selection: { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" },
};
const catalog: ModelPartnerCatalog = { instanceEntries: [], modelOptionsByInstance: new Map() };
const owedReview: TurnModelPartnerState = {
  ...NO_TURN_PARTNER_STATE,
  turnId: RunId.make("run:partner-offer"),
  needsManualReview: true,
  canRequestManualReview: true,
};

const offer = (overrides: Partial<TurnPartnerOfferInput> = {}) =>
  resolveTurnPartnerOffer({
    eligible: true,
    state: NO_TURN_PARTNER_STATE,
    notice: null,
    control: null,
    partnerName: "Night Shift",
    buildCatalog: () => catalog,
    missingReviewer: () => [],
    describeMissingReviewer: (missing) => missing.map(({ role }) => role).join(" + "),
    ...overrides,
  });

it("keeps an owed review runnable while its reviewer is available, and says what a missing one lacks", () => {
  expect(offer({ state: owedReview, notice: "review" })).toEqual({
    catalog,
    reviewerUnavailable: null,
  });
  const missing: ModelPartnerAvailability["missingRoles"] = [
    { role: "reviewer", selection: reviewer.selection },
  ];
  expect(offer({ state: owedReview, notice: "review", missingReviewer: () => missing })).toEqual({
    catalog,
    reviewerUnavailable: "reviewer",
  });
});

it("offers a partner run's controls before the turn has taken a step, and nothing without them", () => {
  const paused = { ...emptyModelPartnerControlState(), paused: true };
  expect(offer({ control: paused })).toEqual({ catalog, reviewerUnavailable: null });
  expect(offer({ control: paused, eligible: false })).toEqual({
    catalog: null,
    reviewerUnavailable: null,
  });
  expect(offer({ control: paused, partnerName: null })).toEqual({
    catalog: null,
    reviewerUnavailable: null,
  });
  expect(offer()).toEqual({ catalog: null, reviewerUnavailable: null });
});

it("does not read the reviewer of a turn that owes no review", () => {
  const missingReviewer = () => {
    throw new Error("read");
  };
  expect(offer({ control: { ...emptyModelPartnerControlState() }, missingReviewer })).toEqual({
    catalog,
    reviewerUnavailable: null,
  });
});
