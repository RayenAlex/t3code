import { providerModelKey, sortProviderModelItems } from "@t3tools/client-runtime/model-ordering";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelPartnerRoleTarget } from "@t3tools/contracts/modelPartner";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { useEnvironmentModelPreferences } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import {
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { Button } from "../ui/button";
import { Combobox, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "../ui/combobox";
import { InputGroup, InputGroupAddon } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SelectButton } from "../ui/select";
import {
  type ModelPartnerCatalog,
  encodeModelPartnerRoleTarget,
  modelPartnerModelLabel,
  pickModelPartnerRoleTarget,
} from "./modelPartner.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

/** A model another environment runs. The local catalog can name it, not describe it. */
export type ModelPartnerRemoteTarget = Extract<
  ModelPartnerRoleTarget,
  { readonly kind: "model" }
> & {
  readonly environmentId: NonNullable<
    Extract<ModelPartnerRoleTarget, { readonly kind: "model" }>["environmentId"]
  >;
};

export function modelPartnerRemoteTarget(
  target: ModelPartnerRoleTarget | null | undefined,
): ModelPartnerRemoteTarget | null {
  return target?.kind === "model" && target.environmentId !== undefined
    ? (target as ModelPartnerRemoteTarget)
    : null;
}

interface ModelRow {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly slug: string;
  readonly option: ModelEsque;
  readonly entry: ProviderInstanceEntry;
}

type Tab =
  | { readonly kind: "favorites" }
  | { readonly kind: "all" }
  | { readonly kind: "provider"; readonly entry: ProviderInstanceEntry };

const FAVORITES: Tab = { kind: "favorites" };
const ALL: Tab = { kind: "all" };

function tabKey(tab: Tab): string {
  return tab.kind === "provider" ? tab.entry.instanceId : tab.kind;
}

function modelRows(catalog: ModelPartnerCatalog): ModelRow[] {
  return catalog.instanceEntries
    .filter((entry) => entry.enabled)
    .flatMap((entry) => {
      const seen = new Set<string>();
      return (catalog.modelOptionsByInstance.get(entry.instanceId) ?? []).flatMap(
        (option): ModelRow[] => {
          // Antigravity's default names whichever model it resolves to, so it is not a model of its own.
          if (
            seen.has(option.slug) ||
            (entry.driverKind === "antigravity" && option.slug === ANTIGRAVITY_DEFAULT_MODEL)
          ) {
            return [];
          }
          seen.add(option.slug);
          return [
            {
              key: providerModelKey(entry.instanceId, option.slug),
              instanceId: entry.instanceId,
              slug: option.slug,
              option,
              entry,
            },
          ];
        },
      );
    });
}

/** The list row a role's local model sits on, or null for Lead, None, and another environment's model. */
function selectedRowKey(
  value: ModelPartnerRoleTarget | null,
  rows: ReadonlyArray<ModelRow>,
): string | null {
  if (value?.kind !== "model" || value.environmentId !== undefined) return null;
  const selection = value.selection;
  return (
    rows.find(
      (row) =>
        row.instanceId === selection.instanceId &&
        (row.slug === selection.model || row.option.aliases?.includes(selection.model)),
    )?.key ?? null
  );
}

const PILL_CLASS_NAME =
  "inline-flex min-w-0 max-w-52 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2.5 py-1 text-xs leading-5 whitespace-nowrap text-muted-foreground outline-none hover:bg-foreground/[0.07] hover:text-foreground focus-visible:bg-foreground/[0.07] focus-visible:text-foreground aria-pressed:bg-foreground aria-pressed:text-background";
const SCROLL_PILL_CLASS_NAME =
  "grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground aria-disabled:cursor-default aria-disabled:opacity-36 aria-disabled:hover:bg-transparent";

/** The tabs above the model list, which scroll sideways once they do not fit. */
function ModelPillRail(props: {
  readonly railRef: RefObject<HTMLDivElement | null>;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { railRef } = props;
  const rowRef = useRef<HTMLDivElement>(null);
  const pillsRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false });
  const refresh = useStableCallback(() => {
    const row = rowRef.current;
    const rail = railRef.current;
    const pills = pillsRef.current;
    if (!row || !rail || !pills) return;
    const next = {
      overflow: pills.offsetWidth > row.clientWidth,
      left: rail.scrollLeft > 1,
      right: rail.scrollLeft < rail.scrollWidth - rail.clientWidth - 1,
    };
    setEdges((current) =>
      current.overflow === next.overflow &&
      current.left === next.left &&
      current.right === next.right
        ? current
        : next,
    );
  });
  // Measured when the row attaches and whenever it or its pills resize, before the first paint.
  const bindRow = (row: HTMLDivElement | null) => {
    rowRef.current = row;
    const rail = railRef.current;
    const pills = pillsRef.current;
    if (!row || !rail || !pills) return;
    refresh();
    const stopResize = observeResize([row, pills], refresh);
    return () => {
      stopResize();
      rowRef.current = null;
    };
  };
  const scroll = (direction: -1 | 1) => {
    const rail = railRef.current;
    if (!rail || !(direction === -1 ? edges.left : edges.right)) return;
    rail.scrollBy({ left: direction * Math.max(1, rail.clientWidth - 24) });
  };
  return (
    <div ref={bindRow} dir="ltr" className="flex items-center px-1">
      <div
        ref={railRef}
        role="group"
        aria-label={gt`Providers`}
        onScroll={refresh}
        className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto overflow-y-hidden overscroll-x-contain py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <div ref={pillsRef} className="flex w-max items-center gap-0.5">
          {props.children}
        </div>
      </div>
      {edges.overflow ? (
        <div className="flex shrink-0 items-center gap-0.5 ps-1">
          <button
            type="button"
            aria-label={gt`Scroll providers left`}
            aria-disabled={!edges.left}
            onClick={() => scroll(-1)}
            className={SCROLL_PILL_CLASS_NAME}
          >
            <ChevronLeftIcon aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={gt`Scroll providers right`}
            aria-disabled={!edges.right}
            onClick={() => scroll(1)}
            className={SCROLL_PILL_CLASS_NAME}
          >
            <ChevronRightIcon aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

function QuickPick(props: {
  readonly selected: boolean;
  readonly onClick: () => void;
  /** Spoken for the chip when what it draws would run together, as a name and a place do. */
  readonly ariaLabel?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="xs-pill"
      variant={props.selected ? "secondary" : "outline"}
      aria-pressed={props.selected}
      aria-label={props.ariaLabel}
      className="max-w-full min-w-0"
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  );
}

function ModelPartnerModelPickerPopup(props: {
  readonly ariaLabelledBy: string | undefined;
  readonly catalog: ModelPartnerCatalog;
  /** Whose favorites star the list. Without one nothing is starred. */
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly value: ModelPartnerRoleTarget | null;
  /** The remote target this role started on, kept selectable so leaving it can be undone. */
  readonly preservedRemote: ModelPartnerRemoteTarget | null;
  readonly allowNone: boolean;
  readonly onChange: (target: ModelPartnerRoleTarget | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const searchRef = useRef<HTMLInputElement>(null);
  const { favorites } = useEnvironmentModelPreferences(props.environmentId ?? null);
  const entries = props.catalog.instanceEntries.filter((entry) => entry.enabled);
  const rows = modelRows(props.catalog);
  const favoriteKeys = new Set(
    favorites.map((favorite) => providerModelKey(favorite.provider, favorite.model)),
  );
  const hasFavorites = rows.some((row) => favoriteKeys.has(row.key));
  const selectedKey = selectedRowKey(props.value, rows);
  const [query, setQuery] = useState("");
  const [selectedTab, setSelectedTab] = useState<Tab>(() => {
    const current = rows.find((row) => row.key === selectedKey);
    // Open on where the model in use is, or on the list a person is most likely to pick from.
    if (current === undefined) return hasFavorites ? FAVORITES : ALL;
    return favoriteKeys.has(current.key) ? FAVORITES : { kind: "provider", entry: current.entry };
  });
  const tab = selectedTab.kind === "favorites" && !hasFavorites ? ALL : selectedTab;
  const railRef = useRef<HTMLDivElement>(null);
  const searching = query.trim() !== "";
  const visible = searching
    ? rankModelPickerSearch(rows, query, (row) => ({
        name: row.option.name,
        slug: row.option.slug,
        ...(row.option.shortName ? { shortName: row.option.shortName } : {}),
        ...(row.option.subProvider ? { subProvider: row.option.subProvider } : {}),
        driverKind: row.entry.driverKind,
        providerDisplayName: row.entry.displayName,
        isFavorite: favoriteKeys.has(row.key),
      }))
    : sortProviderModelItems(
        rows.filter((row) =>
          tab.kind === "all"
            ? true
            : tab.kind === "favorites"
              ? favoriteKeys.has(row.key)
              : row.instanceId === tab.entry.instanceId,
        ),
        {
          favoriteModelKeys: favoriteKeys,
          groupFavorites: tab.kind !== "favorites",
          instanceOrder: tab.kind === "favorites" ? entries.map((entry) => entry.instanceId) : [],
        },
      );
  const visibleKeys = visible.map((row) => row.key);
  const tabs: ReadonlyArray<Tab> = [
    ...(hasFavorites ? [FAVORITES] : []),
    ALL,
    ...entries.map((entry) => ({ kind: "provider" as const, entry })),
  ];
  const searchLabel = gt`Search models...`;

  const choose = (encoded: string) => {
    props.onChange(pickModelPartnerRoleTarget(encoded, props.value, props.preservedRemote));
    props.onClose();
  };
  const pickRow = (row: ModelRow) => {
    // Picking the model already set keeps its reasoning options instead of resetting the role.
    const inUse = selectedKey === row.key && props.value?.kind === "model" ? props.value : null;
    choose(
      encodeModelPartnerRoleTarget({
        kind: "model",
        selection: { instanceId: row.instanceId, model: inUse?.selection.model ?? row.slug },
      }),
    );
  };
  const remoteLabel =
    props.preservedRemote === null
      ? ""
      : modelPartnerModelLabel(props.catalog, props.preservedRemote.selection, {
          includeOptions: true,
          remote: true,
        });
  const remoteEnvironmentLabel =
    props.preservedRemote === null
      ? ""
      : gt`Environment: ${{ environment: props.preservedRemote.environmentId }}`;
  const remoteSelected =
    props.preservedRemote !== null &&
    props.value?.kind === "model" &&
    props.value.environmentId === props.preservedRemote.environmentId &&
    props.value.selection.instanceId === props.preservedRemote.selection.instanceId &&
    props.value.selection.model === props.preservedRemote.selection.model;

  return (
    <PopoverPopup
      side="bottom"
      align="start"
      padding="none"
      width="lg"
      collisionAvoidance={{ side: "flip", align: "shift" }}
      initialFocus={searchRef}
    >
      <div className="grid min-w-0 gap-1 p-1" data-model-partner-model-picker="true">
        <Combobox<string>
          inline
          open
          items={rows.map((row) => row.key)}
          filteredItems={visibleKeys}
          inputValue={query}
          filter={null}
          autoHighlight
          value={selectedKey}
          onValueChange={(key) => {
            const row = visible.find((candidate) => candidate.key === key);
            if (row) pickRow(row);
          }}
        >
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon aria-hidden />
            </InputGroupAddon>
            <ComboboxInput
              ref={searchRef}
              size="sm"
              unstyled
              showTrigger={false}
              className="min-w-0"
              aria-label={searchLabel}
              placeholder={searchLabel}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                // A composing Enter confirms the candidate; it does not pick the highlighted row.
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  (
                    event as typeof event & { preventBaseUIHandler?: () => void }
                  ).preventBaseUIHandler?.();
                  event.stopPropagation();
                  return;
                }
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                props.onClose();
              }}
            />
            {query !== "" ? (
              <InputGroupAddon align="inline-end">
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Clear search`}
                  onClick={() => setQuery("")}
                >
                  <XIcon />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          {/* Quick picks are toggle buttons, not listbox options: the listbox below owns arrow keys. */}
          <div
            role="group"
            aria-labelledby={props.ariaLabelledBy}
            className="flex flex-wrap items-center gap-1 border-b border-border/60 px-1 pt-1 pb-1.5"
          >
            {props.allowNone ? (
              <QuickPick
                selected={props.value === null}
                onClick={() => choose(encodeModelPartnerRoleTarget(null))}
              >
                <T>None</T>
              </QuickPick>
            ) : null}
            <QuickPick
              selected={props.value?.kind === "lead"}
              onClick={() => choose(encodeModelPartnerRoleTarget({ kind: "lead" }))}
            >
              <T>Lead</T>
            </QuickPick>
            {props.preservedRemote ? (
              <QuickPick
                selected={remoteSelected}
                ariaLabel={`${remoteLabel}, ${remoteEnvironmentLabel}`}
                onClick={() => choose(encodeModelPartnerRoleTarget(props.preservedRemote))}
              >
                <span className="min-w-0 truncate">{remoteLabel}</span>
                <span className="shrink-0 text-2xs opacity-70" dir="ltr">
                  {remoteEnvironmentLabel}
                </span>
              </QuickPick>
            ) : null}
          </div>
          {tabs.length > 1 ? (
            <ModelPillRail railRef={railRef}>
              {tabs.map((candidate) => {
                const badge =
                  candidate.kind === "provider" &&
                  shouldShowInstanceBadge(candidate.entry, props.catalog.instanceEntries);
                return (
                  <button
                    key={tabKey(candidate)}
                    type="button"
                    aria-pressed={!searching && tabKey(candidate) === tabKey(tab)}
                    onClick={() => {
                      setSelectedTab(candidate);
                      setQuery("");
                    }}
                    className={PILL_CLASS_NAME}
                  >
                    {candidate.kind === "provider" ? (
                      <ProviderInstanceIcon
                        driverKind={candidate.entry.driverKind}
                        displayName={candidate.entry.displayName}
                        accentColor={candidate.entry.accentColor}
                        acpRegistryAgentId={candidate.entry.acpRegistryAgentId}
                        acpRegistryIconUrl={candidate.entry.acpRegistryIconUrl}
                        size="compact"
                        iconClassName="size-3.5"
                        showBadge={badge}
                        badgeText={
                          badge
                            ? resolveProviderInstanceInitials(candidate.entry, entries)
                            : undefined
                        }
                      />
                    ) : null}
                    <span className="min-w-0 truncate">
                      {candidate.kind === "provider"
                        ? candidate.entry.displayName
                        : candidate.kind === "favorites"
                          ? gt`Favorites`
                          : gt`All`}
                    </span>
                  </button>
                );
              })}
            </ModelPillRail>
          ) : null}
          <ComboboxList aria-label={gt`Models`} scrollAreaClassName="max-h-60">
            {visible.map((row, index) => (
              <ComboboxItem
                key={row.key}
                hideIndicator
                selectedFill={false}
                index={index}
                value={row.key}
                className="w-full min-w-0"
              >
                <ProviderInstanceIcon
                  driverKind={row.entry.driverKind}
                  displayName={row.entry.displayName}
                  accentColor={row.entry.accentColor}
                  acpRegistryAgentId={row.entry.acpRegistryAgentId}
                  acpRegistryIconUrl={row.entry.acpRegistryIconUrl}
                  size="compact"
                  iconClassName="size-4"
                  showBadge={shouldShowInstanceBadge(row.entry, props.catalog.instanceEntries)}
                  badgeText={resolveProviderInstanceInitials(row.entry, entries)}
                  indicatorBackground="var(--popover)"
                />
                <span className="min-w-0 flex-1 truncate">
                  {getDisplayModelName(row.option)}
                  {/* The logo is decorative, so name the provider for screen readers. */}
                  <span className="sr-only">, {row.entry.displayName}</span>
                </span>
                {row.option.subProvider ? (
                  <span className="min-w-0 shrink truncate text-xs text-muted-foreground/70">
                    {row.option.subProvider}
                  </span>
                ) : null}
                {favoriteKeys.has(row.key) ? (
                  <StarIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 fill-current text-warning"
                  />
                ) : null}
                <span
                  className="flex size-3.5 shrink-0 items-center justify-center"
                  aria-hidden="true"
                >
                  {selectedKey === row.key ? <CheckIcon className="size-3.5" /> : null}
                </span>
              </ComboboxItem>
            ))}
          </ComboboxList>
          <ComboboxEmpty>
            {searching ? gt`No models match your search.` : gt`No models available.`}
          </ComboboxEmpty>
        </Combobox>
      </div>
    </PopoverPopup>
  );
}

/** Chooses the model that fills a partner role: Lead, None, a local model, or one kept from another environment. */
export function ModelPartnerModelPicker(props: {
  readonly id: string | undefined;
  readonly ariaLabelledBy: string | undefined;
  readonly catalog: ModelPartnerCatalog;
  /** Whose favorites star the list. Without one nothing is starred. */
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly value: ModelPartnerRoleTarget | null;
  /** The remote target this role started on, kept selectable so leaving it can be undone. */
  readonly preservedRemote: ModelPartnerRemoteTarget | null;
  readonly allowNone: boolean;
  readonly triggerLabel: string;
  readonly onChange: (target: ModelPartnerRoleTarget | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const { value } = props;
  const localSelection =
    value?.kind === "model" && value.environmentId === undefined ? value.selection : null;
  const localEntry =
    localSelection === null
      ? undefined
      : props.catalog.instanceEntries.find(
          (entry) => entry.instanceId === localSelection.instanceId,
        );

  return (
    // Not modal: the partner popover underneath stays open, and a click or Escape outside this
    // picker closes only the picker.
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <SelectButton
            id={props.id}
            size="sm"
            role="combobox"
            aria-haspopup="listbox"
            aria-labelledby={props.ariaLabelledBy}
            className="w-full min-w-0"
          >
            {localEntry ? (
              <ProviderInstanceIcon
                driverKind={localEntry.driverKind}
                displayName={localEntry.displayName}
                accentColor={localEntry.accentColor}
                acpRegistryAgentId={localEntry.acpRegistryAgentId}
                acpRegistryIconUrl={localEntry.acpRegistryIconUrl}
                size="compact"
                iconClassName="size-3.5"
                className="me-1.5"
              />
            ) : null}
            {props.triggerLabel}
          </SelectButton>
        }
      />
      {/* Mounted per opening, so the search and the tab start over each time. */}
      {open ? (
        <ModelPartnerModelPickerPopup
          ariaLabelledBy={props.ariaLabelledBy}
          catalog={props.catalog}
          environmentId={props.environmentId}
          value={props.value}
          preservedRemote={props.preservedRemote}
          allowNone={props.allowNone}
          onChange={props.onChange}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </Popover>
  );
}
