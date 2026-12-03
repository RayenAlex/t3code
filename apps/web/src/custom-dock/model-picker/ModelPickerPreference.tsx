import { useStore } from "zustand";

import { Checkbox } from "../../components/ui/checkbox";
import { dockPreferences, useDockCopy } from "../host/panelContext";

export function ModelPickerPreference() {
  const enabled = useStore(dockPreferences, (state) => state.composerModelPickerEnabled);
  const copy = useDockCopy();
  return (
    <label className="flex items-center gap-2">
      <Checkbox
        checked={enabled}
        onCheckedChange={(checked) =>
          dockPreferences.getState().setComposerModelPickerEnabled(checked)
        }
      />
      {copy.modelPickerPreference}
    </label>
  );
}
