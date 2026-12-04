import { createFileRoute } from "@tanstack/react-router";
import { SafeDataSettingsPanel } from "../safe-xlsx/SafeDataSettingsPanel";

export const Route = createFileRoute("/_chat/settings/safe-data")({
  component: SafeDataSettingsPanel,
});
