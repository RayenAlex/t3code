import { T3Voice } from "app-t3voice";
import * as Atom from "effect/reactivity/Atom";
import { Appearance } from "nitro-ui-renderer";

import { applyLanguage } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { applyLoadedConnectionTraces, setConnectionTracesEnabled } from "./connectionTraces.ts";
import {
  createPreferencesStore,
  DEFAULT_PREFERENCES,
  type Preferences,
  type PreferencesUpdate,
} from "./preferences.logic.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * The RN app keeps these in its own SQLite store, not in client-runtime, so the trial keeps them as
 * a file beside its environment caches. Clearing client storage leaves it alone.
 */
const PREFERENCES_FILE = "preferences.json";

export const preferencesAtom = Atom.make<Preferences>(DEFAULT_PREFERENCES).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:preferences"),
);

export const preferencesLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:preferences-loaded"),
);

const store = createPreferencesStore({
  file: {
    read: () => t3Platform().readCacheFileSync(PREFERENCES_FILE),
    write: (contents) => t3Platform().writeCacheFile(PREFERENCES_FILE, contents),
  },
  onChange: (next) => appAtomRegistry.set(preferencesAtom, next),
});

/** The device's languages in preference order, for the "system" language setting. */
function systemLocales(): ReadonlyArray<string> {
  const locales: string[] = [];
  try {
    locales.push(...new T3Voice().preferredLocales());
  } catch {}
  // Android's T3Voice lists none; Hermes reports the device locale.
  try {
    locales.push(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {}
  return locales;
}

let applied = false;

/**
 * Reads the saved preferences and applies the theme, once, before the app module loads. The
 * file is small and read synchronously, so the first render already has the saved shelves,
 * filters and theme, and nothing can save a preference before they are read. A read that fails
 * leaves them unloaded, so the next load or save reads the file again.
 */
export function loadPreferences(): void {
  if (applied || !store.load()) return;
  applied = true;
  const preferences = store.read();
  Appearance.setColorScheme(preferences.theme);
  applyLoadedConnectionTraces(preferences.connectionTracesEnabled);
  void applyLanguage(preferences.language, systemLocales());
  appAtomRegistry.set(preferencesLoadedAtom, true);
}

export function preferencesAreLoaded(): boolean {
  return store.isLoaded();
}

export function readPreferences(): Preferences {
  return store.read();
}

/**
 * A patch applies now and is written after any earlier save. An update sees the preferences as
 * they are when its turn comes, and applies only once its write has landed. Nothing is saved
 * while the file could not be read.
 */
export function savePreferences(update: Partial<Preferences> | PreferencesUpdate): Promise<void> {
  loadPreferences();
  const saving = store.save(update);
  if (typeof update !== "function" && store.isLoaded()) {
    if (update.theme !== undefined) Appearance.setColorScheme(update.theme);
    if (update.language !== undefined) void applyLanguage(update.language, systemLocales());
    if (update.connectionTracesEnabled !== undefined) {
      setConnectionTracesEnabled(update.connectionTracesEnabled);
    }
  }
  return saving;
}
