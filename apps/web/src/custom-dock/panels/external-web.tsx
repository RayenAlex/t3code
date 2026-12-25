import { ExternalLink, Globe, Plus, RotateCw, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useStore } from "zustand";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { randomUUID } from "../../lib/utils";
import en from "../copy/en.json";
import { externalPanelDocument, parseExternalPanelUrl } from "../host/externalUrl";
import { dockPreferences, useDockCopy } from "../host/panelContext";
import type { CustomDockPanelDefinition, ExternalWebPanelConfig } from "../host/types";

export function ExternalPanelFrame({ config }: { readonly config: ExternalWebPanelConfig }) {
  const copy = useDockCopy();
  const url = parseExternalPanelUrl(config.url);
  const [reloadTick, setReloadTick] = useState(0);
  const srcDoc = externalPanelDocument(config.url, config.title, globalThis.location.origin);
  if (!url) return <p className="p-3 text-xs text-destructive-foreground">{copy.invalidUrl}</p>;

  return (
    <div className="flex h-full min-h-56 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-3 py-2">
        <p
          className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground"
          aria-label={url.origin}
        >
          {url.origin}
        </p>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={copy.reloadPanel}
          onClick={() => setReloadTick((tick) => tick + 1)}
        >
          <RotateCw />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={copy.openOutside}
          render={<a href={url.href} target="_blank" rel="noreferrer noopener" />}
        >
          <ExternalLink />
        </Button>
      </div>
      {srcDoc !== null ? (
        // oxlint-disable-next-line react/iframe-missing-sandbox -- The trusted wrapper uses CSP to block scripts and limit the nested sandbox to one external origin.
        <iframe
          key={`${url.href}:${reloadTick}`}
          srcDoc={srcDoc}
          title={config.title}
          referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 bg-background"
        />
      ) : null}
    </div>
  );
}

function ExternalForm({
  panel,
  onDone,
}: {
  readonly panel: ExternalWebPanelConfig | null;
  readonly onDone: () => void;
}) {
  const copy = useDockCopy();
  const nameId = useId();
  const urlId = useId();
  const [name, setName] = useState(panel?.title ?? "");
  const [url, setUrl] = useState(panel?.url ?? "");
  const [submitted, setSubmitted] = useState(false);
  const invalid = submitted && parseExternalPanelUrl(url) === null;
  return (
    <form
      className="space-y-3 rounded-lg border border-border bg-background p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(true);
        const safe = parseExternalPanelUrl(url);
        if (!safe || name.trim() === "") return;
        const dock = dockPreferences.getState();
        dock.upsertExternalPanel({
          id: panel?.id ?? `external-${randomUUID()}`,
          title: name.trim(),
          url: safe.href,
        });
        onDone();
      }}
    >
      <div className="space-y-1">
        <label className="text-xs font-medium" htmlFor={nameId}>
          {copy.panelTitle}
        </label>
        <Input
          id={nameId}
          nativeInput
          required
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </div>
      <div className="space-y-1">
        <label className="text-xs font-medium" htmlFor={urlId}>
          {copy.panelUrl}
        </label>
        <Input
          id={urlId}
          nativeInput
          required
          type="url"
          value={url}
          aria-invalid={invalid}
          onChange={(event) => setUrl(event.currentTarget.value)}
        />
        {invalid && (
          <p role="alert" className="text-xs text-destructive-foreground">
            {copy.invalidUrl}
          </p>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onDone}>
          {copy.cancel}
        </Button>
        <Button type="submit" size="sm">
          {copy.save}
        </Button>
      </div>
    </form>
  );
}

export function ExternalWebSettings() {
  const copy = useDockCopy();
  const panels = useStore(dockPreferences, (state) => state.externalPanels);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const current = panels.find((panel) => panel.id === editing) ?? null;
  return (
    <section className="space-y-3 p-3">
      <div className="space-y-2">
        <p className="text-xs leading-relaxed text-muted-foreground">{copy.noExternal}</p>
        <Button size="sm" variant="outline" onClick={() => setEditing("new")}>
          <Plus />
          {copy.addPanel}
        </Button>
      </div>
      {editing && <ExternalForm key={editing} panel={current} onDone={() => setEditing(null)} />}
      {panels.map((panel) => (
        <div key={panel.id} className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex min-w-0 items-start gap-2">
            <Globe className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <h3 className="truncate text-sm font-medium">{panel.title}</h3>
              <p
                className="truncate font-mono text-2xs text-muted-foreground"
                aria-label={panel.url}
              >
                {panel.url}
              </p>
            </div>
          </div>
          <div className="flex items-center justify-between gap-1">
            <Button size="xs" variant="ghost" onClick={() => setEditing(panel.id)}>
              {copy.editPanel}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost-destructive"
              aria-label={copy.deletePanel}
              onClick={() => {
                if (editing === panel.id) setEditing(null);
                dockPreferences.getState().removeExternalPanel(panel.id);
              }}
            >
              <Trash2 />
            </Button>
          </div>
        </div>
      ))}
      <p className="text-xs leading-relaxed text-muted-foreground">{copy.frameNotice}</p>
    </section>
  );
}

export const panelDefinition: CustomDockPanelDefinition = {
  id: "external-web",
  title: en.external,
  icon: "globe",
  order: 20,
  renderPanel: () => <ExternalWebSettings />,
};
