import * as Schema from "effect/Schema";

import {
  getLocalStorageRawItem,
  hasWebLocalStorage,
  setLocalStorageItem,
} from "../../hooks/useLocalStorage";
import { configureCompressedReasoningStore } from "@t3tools/client-runtime/state/models";

const COMPRESSED_REASONING_STORAGE_KEY = "t3-custom-dock:compressed-reasoning-v1";

// The flags outlive a reload on the web only; other clients keep them for the session.
configureCompressedReasoningStore({
  has: hasWebLocalStorage,
  get: () => getLocalStorageRawItem(COMPRESSED_REASONING_STORAGE_KEY),
  set: (raw) =>
    setLocalStorageItem(COMPRESSED_REASONING_STORAGE_KEY, JSON.parse(raw), Schema.Unknown),
});

export {
  COMPRESSED_REASONING_RATIO,
  observedModelRate,
  rememberSettledModelRate,
  RECENT_RATE_TTL_MS,
  usesCompressedReasoningSummary,
} from "@t3tools/client-runtime/state/models";
