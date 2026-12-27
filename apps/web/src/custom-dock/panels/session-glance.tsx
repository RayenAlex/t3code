import { Tabs } from "@base-ui/react/tabs";
import { Activity, ListTodo, Timer } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import en from "../copy/en.json";
import { DockTab, DockTabList } from "../host/DockTabs";
import { useDockCopy, useDockRuntime } from "../host/panelContext";
import type { CustomDockPanelDefinition } from "../host/types";
import { ComposerStatusBar } from "./session-glance/ComposerStatusBar";
import { SessionPlanTab } from "./session-glance/SessionPlanTab";
import { SessionTelemetryTab } from "./session-glance/SessionTelemetryTab";

export { ComposerTaskPlan } from "./session-glance/TaskCoordinationCard";
export { ComposerStatusMetrics, ComposerStatusProgress } from "./session-glance/ComposerStatusBar";

function SessionGlancePanel() {
  const copy = useDockCopy();
  const { snapshot } = useDockRuntime();
  const [details, setDetails] = useState(false);
  if (!snapshot) return null;
  return (
    <section aria-label={copy.glance} className="p-3">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Activity className="size-3.5 text-primary" />
          {copy.glance}
        </h3>
        <Button
          size="xs"
          variant="ghost"
          aria-pressed={details}
          onClick={() => setDetails((value) => !value)}
        >
          {details ? copy.details : copy.compact}
        </Button>
      </div>
      <Tabs.Root defaultValue="plan">
        <DockTabList aria-label={copy.glance}>
          <DockTab value="plan">
            <ListTodo className="size-3.5" />
            {copy.plan}
          </DockTab>
          <DockTab value="telemetry">
            <Timer className="size-3.5" />
            {copy.telemetry}
          </DockTab>
        </DockTabList>
        <Tabs.Panel value="plan" className="mt-2.5 outline-none">
          <SessionPlanTab snapshot={snapshot} details={details} />
        </Tabs.Panel>
        <Tabs.Panel value="telemetry" className="mt-2.5 outline-none">
          <SessionTelemetryTab snapshot={snapshot} details={details} />
        </Tabs.Panel>
      </Tabs.Root>
    </section>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "session-glance",
  title: en.glance,
  icon: "activity",
  order: 10,
  renderPanel: () => <SessionGlancePanel />,
  renderComposerBar: () => <ComposerStatusBar />,
};
