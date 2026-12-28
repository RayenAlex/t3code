import {
  CONTAIN_SCROLL_FRAGMENT_KEY,
  INERT_LINKS_FRAGMENT_KEY,
  PROTOTYPE_INSPECT_METHOD,
  PROTOTYPE_INSPECT_RESULT_METHOD,
  PROTOTYPE_PAGE_STATE_METHOD,
  PROTOTYPE_REPORT_STATE_METHOD,
  THEME_FRAGMENT_KEY,
} from "./protocol.ts";

const ACTIVE_SELECTOR =
  '[role="tab"][aria-selected="true"], [aria-current="page"], [aria-current="true"], [role="tab"][data-state="active"], button[data-state="active"], a[data-state="active"], [aria-pressed="true"]';
const SEMANTIC_SELECTOR =
  'table, form, [role="dialog"], [role="tabpanel"], [role="region"], section, article, nav, aside, header, footer, ul, ol, dl, figure';
const CLASS_ACTIVE_SELECTOR =
  'button.active, a.active, li.active, [role="tab"].active, [role="button"].active';
const INTERACTIVE_SELECTOR = 'button, a, li, [role="tab"], [role="button"]';
const ACTIVE_CONTROL_GROUP_SELECTOR = '[role="tablist"], [role="group"], [role="toolbar"]';
const SWITCH_BUTTON_SELECTOR = 'button, [role="button"], [role="tab"]';
const CONCRETE_TARGET_SELECTOR = "button, a, input, select, textarea, td, th, label";
const EXPLICIT_PANEL_SELECTOR = '[role="tabpanel"], [data-panel]';
const SHOW_TEXT_NODES = 4;
const POINT_TARGET_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="tab"], [role="switch"], td, th, label';
const ROW_SELECTOR = 'tr, li, [role="row"]';
const HEADING_SELECTOR = "caption, h1, h2, h3, h4";
const FRAGMENT_KEYS = [THEME_FRAGMENT_KEY, CONTAIN_SCROLL_FRAGMENT_KEY, INERT_LINKS_FRAGMENT_KEY];
const UNMARKED_TAGS = new Set(["SCRIPT", "STYLE", "HTML", "BODY"]);
const SAFE_ID = /^[A-Za-z][\w-]*$/;
const SAFE_TEST_ID = /^[\w-]+$/;
const MUTATION_THROTTLE_MS = 200;
const CLICK_CONFIRM_WINDOW_MS = 2000;
const HASH_MAX_LENGTH = 200;
const STATE_KEY_BUDGET = 360;
const CONTROL_TEXT_LENGTH = 30;
const CONFIRMED_STATES_PER_SLOT = 16;
const HEADING_TEXT_LENGTH = 60;
const MIN_ACTIVE_LABEL_BUDGET = 6;
const GROUP_ORIGIN_SLOTS = 32;
// Node.DOCUMENT_POSITION_*; the vm sandbox that runs the tests has no Node global.
const DOCUMENT_POSITION_DISCONNECTED = 1;
const DOCUMENT_POSITION_FOLLOWING = 4;
const LABEL_MAX_LENGTH = 150;
const POINT_TEXT_LENGTH = 120;
const ROW_TEXT_LENGTH = 180;
const BOX_TEXT_LENGTH = 220;
const POINT_SAMPLE_OFFSETS = [
  [0, 0],
  [-4, 0],
  [4, 0],
  [0, -4],
  [0, 4],
];
const EMPTY_DETAIL = { selector: "", tag: "", sectionTitle: "", text: "" };

if (window.parent !== window) {
  let pendingClick = null;
  let sent = null;
  let mutationTimer = 0;
  const learnedBindings = new Map();
  const confirmedIdentities = new Map();
  const knownGroups = new Map();
  const groupOrigins = new WeakMap();
  const panelHeadings = new WeakMap();

  const collapse = (value, max) =>
    String(value ?? "")
      .trimStart()
      .slice(0, max * 4)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  const layoutHidden = (element) => {
    if (typeof element.checkVisibility === "function") {
      return !element.checkVisibility({
        checkVisibilityCSS: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      });
    }
    return (
      element.getClientRects().length === 0 ||
      (typeof getComputedStyle === "function" && getComputedStyle(element).visibility === "hidden")
    );
  };
  const reversedAtTarget = (animation) => {
    let direction = "normal";
    let iterations = 1;
    try {
      const timing = animation.effect?.getTiming?.();
      direction = timing?.direction ?? "normal";
      iterations = Number(timing?.iterations ?? 1);
    } catch {
      direction = "normal";
      iterations = 1;
    }
    const rawIndex = Number.isFinite(iterations) ? Math.ceil(iterations) - 1 : 0;
    const index = Number.isFinite(rawIndex) ? Math.max(0, rawIndex) : 0;
    let reversed =
      direction === "reverse" ||
      (direction === "alternate" && index % 2 === 1) ||
      (direction === "alternate-reverse" && index % 2 === 0);
    if (Number(animation.playbackRate ?? 1) < 0) reversed = !reversed;
    return reversed;
  };
  const ownOpacityTarget = (node) => {
    if (typeof node.getAnimations !== "function") return undefined;
    let animations;
    try {
      animations = node.getAnimations();
    } catch {
      return undefined;
    }
    let target;
    for (const animation of animations) {
      if (animation.playState !== "running" && animation.playState !== "pending") continue;
      let frames;
      try {
        frames = animation.effect?.getKeyframes?.();
      } catch {
        continue;
      }
      if (!frames || frames.length === 0) continue;
      const reversed = reversedAtTarget(animation);
      for (let step = 0; step < frames.length; step++) {
        const frame = frames[reversed ? step : frames.length - 1 - step];
        const value = frame?.opacity;
        if (value !== undefined && value !== null && value !== "") {
          const parsed = Number(value);
          if (Number.isFinite(parsed)) target = parsed;
          break;
        }
      }
    }
    return target;
  };
  const isInActiveView = (element) => {
    const rect = element.getBoundingClientRect();
    if (!(rect.right > 0 && rect.left < window.innerWidth)) return false;
    for (
      let node = element;
      node && typeof node.getAttribute === "function";
      node = node.parentElement
    ) {
      if (layoutHidden(node)) return false;
      if (node.getAttribute("aria-hidden") === "true") return false;
      const animTarget = ownOpacityTarget(node);
      if (animTarget !== undefined) {
        if (animTarget === 0) return false;
      } else {
        const inlineOpacity = node.style?.opacity;
        if (inlineOpacity !== undefined && inlineOpacity !== "" && Number(inlineOpacity) === 0) {
          return false;
        }
        if (
          typeof getComputedStyle === "function" &&
          Number(getComputedStyle(node).opacity ?? "1") === 0
        ) {
          return false;
        }
      }
      if (node.tagName === "BODY") break;
    }
    return true;
  };
  const ownText = (element, max) => collapse(element.innerText ?? element.textContent, max);
  const heaviest = (weights) => [...weights].sort((a, b) => b[1] - a[1])[0]?.[0];

  function readHash() {
    return location.hash
      .replace(/^#/, "")
      .split("&")
      .filter(
        (part) => part && !FRAGMENT_KEYS.some((key) => part === key || part.startsWith(key + "=")),
      )
      .join("&")
      .slice(0, HASH_MAX_LENGTH);
  }

  // location.hash is percent-encoded; the label shows it the way the page spells it.
  function displayHash(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function labelledByElements(element) {
    return (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById?.(id))
      .filter(Boolean);
  }

  function labelledByText(element) {
    return labelledByElements(element)
      .map((node) => normalName(node.textContent))
      .filter(Boolean)
      .join(" ");
  }

  function controlLabel(element) {
    const ariaLabel = normalName(element.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;
    const referenced = labelledByText(element);
    if (referenced) return referenced;
    return normalName(element.textContent) || normalName(element.getAttribute("title"));
  }

  // Only a count such as " (12)" or "（3 笔）" is dropped from an active control's name, and only
  // when no interactive sibling shares the core: "方案 (1)" and "方案 (2)" stay apart, a bracketed
  // business qualifier like "订单（国内）" is kept, and a lone control keeps its name.
  const COUNT_BRACKET = /^[\s+\-−]*\d[\d,\s.]*(?:\s*[^\d\s]{1,4})?$/u;
  const coreName = (value) =>
    normalName(
      String(value ?? "").replace(/[（(【[]([^）)】\]]*)[）)】\]]/gu, (match, inner) =>
        COUNT_BRACKET.test(inner) ? "" : match,
      ),
    );

  function switchName(element) {
    const full = controlLabel(element);
    const core = coreName(full);
    const parent = element.parentElement;
    if (!parent || !core) return full;
    const siblings = [...parent.children].filter(
      (node) => node.matches?.(INTERACTIVE_SELECTOR) && isInActiveView(node),
    );
    const sameCore = siblings.filter((node) => coreName(controlLabel(node)) === core);
    return siblings.length >= 2 && sameCore.length === 1 ? core : full;
  }

  function pushControlLabel(list, element) {
    if (!isInActiveView(element)) return;
    const label = switchName(element);
    if (!label || list.some((control) => control.element === element)) return;
    list.push({ element, label });
  }

  const activeControlGroup = (element) =>
    element.closest(ACTIVE_CONTROL_GROUP_SELECTOR) ?? element.parentElement;

  function readActiveControls() {
    const found = [];
    for (const element of document.querySelectorAll(ACTIVE_SELECTOR))
      pushControlLabel(found, element);
    for (const element of document.querySelectorAll(CLASS_ACTIVE_SELECTOR)) {
      const parent = element.parentElement;
      if (!parent) continue;
      const siblings = [...parent.children].filter(
        (node) => node.matches?.(INTERACTIVE_SELECTOR) && isInActiveView(node),
      );
      const actives = siblings.filter((node) => node.classList.contains("active"));
      if (actives.length === 1 && siblings.length >= 2) {
        pushControlLabel(found, element);
      }
    }
    const groups = new Map();
    for (const control of found) {
      const { element } = control;
      control.solo = element.matches('[role="tab"], [aria-current="page"], [aria-current="true"]');
      const group = activeControlGroup(element);
      if (!group || group.getAttribute("role") === "toolbar") continue;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(control);
    }
    for (const [group, active] of groups) {
      if (active.length !== 1 || active[0].solo) continue;
      const [control] = active;
      const alternatives = group.matches(ACTIVE_CONTROL_GROUP_SELECTOR)
        ? group.querySelectorAll(INTERACTIVE_SELECTOR)
        : group.children;
      control.solo = [...alternatives].some(
        (node) =>
          node !== control.element &&
          node.matches(INTERACTIVE_SELECTOR) &&
          activeControlGroup(node) === group &&
          isInActiveView(node),
      );
    }
    return found;
  }

  function firstVisibleHeading(scope, tag) {
    return scope ? [...scope.querySelectorAll(tag)].find(isInActiveView) : undefined;
  }

  const normalName = (value) =>
    String(value ?? "")
      .trim()
      .replace(/\s+/g, " ");

  function panelDepth(element) {
    let depth = 0;
    for (let node = element.parentElement; node; node = node.parentElement) depth++;
    return depth;
  }

  function readVisiblePanels(mainScope, selector) {
    return [...mainScope.querySelectorAll(selector)]
      .filter(isInActiveView)
      .sort((a, b) => panelDepth(a) - panelDepth(b));
  }

  function panelPath(element, mainScope) {
    const segments = [];
    let node = element;
    while (node && node !== mainScope) {
      const parent = node.parentElement;
      if (!parent) break;
      const index = [...parent.children].indexOf(node);
      segments.unshift(`${node.tagName.toLowerCase()}${index}`);
      const parentId = parent.getAttribute("id") || parent.getAttribute("data-panel");
      if (parentId) return `#${parentId}/${segments.join("/")}`;
      node = parent;
    }
    return segments.join("/");
  }

  function hasInactiveSectionSibling(panel) {
    const parent = panel.parentElement;
    if (!parent) return false;
    return [...parent.children].some(
      (sibling) =>
        sibling !== panel &&
        (sibling.tagName === "SECTION" || sibling.tagName === "ARTICLE") &&
        !isInActiveView(sibling),
    );
  }

  function isNodeInside(node, ancestor) {
    for (let current = node; current; current = current.parentElement) {
      if (current === ancestor) return true;
    }
    return false;
  }

  function isNavigationControl(node) {
    for (let current = node.parentElement; current; current = current.parentElement) {
      if (
        current.tagName === "NAV" ||
        current.tagName === "ASIDE" ||
        current.getAttribute?.("role") === "navigation"
      ) {
        return true;
      }
    }
    return false;
  }

  function isNamedByLocalSegmentSwitch(panel) {
    const parent = panel.parentElement;
    if (!parent) return false;
    return [...parent.querySelectorAll(ACTIVE_SELECTOR)].some((control) => {
      if (
        !isInActiveView(control) ||
        isNodeInside(control, panel) ||
        isNavigationControl(control)
      ) {
        return false;
      }
      return true;
    });
  }

  // A heading inside a nested explicit panel belongs to that panel; the outer panel only
  // borrows a plain nested section's heading when it has none of its own.
  function panelHeading(panel) {
    let borrowed;
    for (const heading of panel.querySelectorAll("h1, h2, h3")) {
      if (!isInActiveView(heading)) continue;
      if (heading.closest(`${EXPLICIT_PANEL_SELECTOR}, section, article`) === panel) return heading;
      if (borrowed) continue;
      let enclosed = false;
      for (
        let node = heading.parentElement;
        !enclosed && node && node !== panel;
        node = node.parentElement
      ) {
        enclosed = node.matches(EXPLICIT_PANEL_SELECTOR);
      }
      if (!enclosed) borrowed = heading;
    }
    return borrowed;
  }

  function readCandidates(panel) {
    const referenced = labelledByElements(panel);
    const heading = panelHeading(panel);
    const candidates = [];
    const add = (source, value, element) => {
      const full = normalName(value);
      if (full) candidates.push({ source, full, core: coreName(full), element });
    };
    add("aria", panel.getAttribute("aria-label"));
    add("labelledBy", labelledByText(panel), referenced.includes(heading) ? heading : undefined);
    add("dataView", panel.getAttribute("data-view"));
    if (heading && !referenced.includes(heading)) add("heading", heading.textContent, heading);
    return candidates;
  }

  function readPanels(mainScope) {
    const explicit = readVisiblePanels(mainScope, EXPLICIT_PANEL_SELECTOR);
    const plain = readVisiblePanels(mainScope, "section, article");
    return [...new Set([...explicit, ...plain])].map((element) => {
      const id = element.getAttribute("id") || element.getAttribute("data-panel") || "";
      return {
        element,
        id,
        base: id || panelPath(element, mainScope),
        explicit: element.matches(EXPLICIT_PANEL_SELECTOR),
        plain: element.matches("section, article"),
        exclusive: hasInactiveSectionSibling(element) && !isNamedByLocalSegmentSwitch(element),
        candidates: readCandidates(element),
      };
    });
  }

  function structuralBase(element, scope) {
    return (
      element.getAttribute("id") ||
      element.getAttribute("data-panel") ||
      panelPath(element, scope) ||
      element.tagName.toLowerCase()
    );
  }

  function readSwitchGroups(scope) {
    const groups = new Map();
    for (const element of scope.querySelectorAll(SWITCH_BUTTON_SELECTOR)) {
      if (!isInActiveView(element) || isNavigationControl(element)) continue;
      if (element.closest('[role="toolbar"]')) continue;
      const parent = element.parentElement;
      const full = controlLabel(element);
      if (!parent || !full) continue;
      if (!groups.has(parent)) {
        groups.set(parent, { base: structuralBase(parent, scope), parent, buttons: [] });
      }
      groups.get(parent).buttons.push({ element, full, core: coreName(full) });
    }
    const switches = [...groups.values()].filter((group) => group.buttons.length >= 2);
    for (const group of switches) {
      const counts = new Map();
      for (const { core } of group.buttons) counts.set(core, (counts.get(core) ?? 0) + 1);
      group.counts = counts;
      group.signature = group.buttons
        .map((button) => groupName(group, button.full))
        .sort()
        .join("\n");
    }
    return switches;
  }

  function readSnapshot() {
    const main = document.querySelector('main, [role="main"]');
    const mainScope = main ?? document.body;
    const groups = readSwitchGroups(document.body);
    for (const group of groups) knownGroups.set(group.base, coreSignature(group));
    return {
      hash: readHash(),
      activeControls: readActiveControls(),
      panels: readPanels(mainScope),
      groups,
      heading:
        firstVisibleHeading(main, "h1") ??
        firstVisibleHeading(main, "h2") ??
        firstVisibleHeading(document.body, "h1"),
    };
  }

  const PANEL_LIKE_SELECTOR = `${EXPLICIT_PANEL_SELECTOR}, section, article`;

  // A switch group may sit inside the panel it drives; buttons of a nested panel stay excluded.
  function ownsButton(panel, button) {
    let node = button.parentElement;
    for (; node && node !== panel.element; node = node.parentElement) {
      if (node.matches?.(PANEL_LIKE_SELECTOR)) return false;
    }
    return node === panel.element;
  }

  // A panel's own buttons can act as its switch, but only a trusted click proves that; a
  // heading that merely shares a name with one of them is not enough (an export card does it too).
  function groupsOutside(panel, groups) {
    return groups.filter((group) => {
      const slots = groupOrigins.get(group.parent) ?? new Map();
      const slot = slotKey(panel);
      const signature = coreSignature(group);
      const origin = slots.get(slot);
      if (origin?.signature === signature) return origin.outside;
      // Slots of panels that left the document are dropped first; the oldest go once the map is full.
      if (!origin && slots.size >= GROUP_ORIGIN_SLOTS) {
        for (const [key, entry] of slots) if (!entry.panel.deref()) slots.delete(key);
        while (slots.size >= GROUP_ORIGIN_SLOTS) slots.delete(slots.keys().next().value);
      }
      const outside = !isNodeInside(group.buttons[0].element, panel.element);
      slots.set(slot, { signature, outside, panel: new WeakRef(panel.element) });
      groupOrigins.set(group.parent, slots);
      return outside;
    });
  }

  function groupsForPanel(panel, groups) {
    return groups
      .map((group) => ({
        ...group,
        buttons: group.buttons.filter(
          (button) =>
            !isNodeInside(button.element, panel.element) || ownsButton(panel, button.element),
        ),
      }))
      .filter((group) => group.buttons.length >= 2);
  }

  function treeDistance(left, right) {
    const chain = [];
    for (let node = left; node; node = node.parentElement) chain.push(node);
    let edges = 0;
    for (let node = right; node; node = node.parentElement, edges++) {
      const shared = chain.indexOf(node);
      if (shared !== -1) return shared + edges;
    }
    return Infinity;
  }

  function matchInGroup(candidate, regionCores, group) {
    const full = group.buttons.find((button) => button.full === candidate.full);
    if (full) {
      const unique = group.buttons.filter((button) => button.core === candidate.core).length === 1;
      return {
        level: unique ? 1 : 2,
        identity: unique ? candidate.core : candidate.full,
        button: full,
      };
    }
    if (!candidate.core) return null;
    const sameCore = group.buttons.filter((button) => button.core === candidate.core);
    if (sameCore.length === 1) return { level: 3, identity: candidate.core, button: sameCore[0] };
    if (!candidate.element) return null;
    const composite = regionCores
      .map((region) =>
        group.buttons.filter((button) => button.core && button.core + region === candidate.core),
      )
      .find((buttons) => buttons.length === 1);
    return composite ? { level: 4, identity: candidate.core, button: composite[0] } : null;
  }

  function matchCandidate(candidate, panel, groups) {
    const regionCores = panel.candidates
      .filter((other) => other.source !== "heading" && other.element !== candidate.element)
      .map((other) => other.core)
      .filter(Boolean);
    const matches = groups
      .map((group) => ({ group, ...matchInGroup(candidate, regionCores, group) }))
      .filter((match) => match.button);
    if (matches.length === 0) return null;
    const level = Math.min(...matches.map((match) => match.level));
    const best = matches.filter((match) => match.level === level);
    if (best.length === 1) return best[0];
    const distances = best.map((match) => treeDistance(panel.element, match.group.parent));
    const nearest = Math.min(...distances);
    const closest = best.filter((_, index) => distances[index] === nearest);
    const identities = new Set(closest.map((match) => match.identity));
    return identities.size === 1 ? closest[0] : null;
  }

  function staticMatches(panel, snapshot) {
    const groups = groupsOutside(panel, snapshot.groups);
    return panel.candidates.map((candidate, index) => {
      const match = groups.length > 0 ? matchCandidate(candidate, panel, groups) : null;
      return match
        ? {
            index,
            source: candidate.source,
            identity: match.identity,
            groupBase: match.group.base,
            button: match.button.element,
          }
        : null;
    });
  }

  const resolveStaticDimensions = (snapshot) =>
    new Map(snapshot.panels.map((panel) => [panel, staticMatches(panel, snapshot)]));

  function slotKey(panel) {
    return `${panel.id ? "id" : "path"}:${panel.base}`;
  }

  function groupName(group, full) {
    const core = coreName(full);
    return core && group.counts.get(core) === 1 ? core : full;
  }

  function coreSignature(group) {
    return group.signature;
  }

  // A learned state is keyed by its full name; a count refresh keeps the same core. The core
  // fallback is unambiguous when every entry with that core names the very same identity.
  function learnedState(mapping, candidate, group) {
    const exact = mapping.get(candidate.full);
    if (exact) return exact;
    if (!candidate.core || group.counts.get(candidate.core) > 1) return undefined;
    const byCore = [...mapping.entries()].filter(([name]) => coreName(name) === candidate.core);
    const identities = new Set(byCore.map(([, state]) => JSON.stringify(state.identity)));
    return byCore.length > 0 && identities.size === 1 ? byCore[0][1] : undefined;
  }

  function learnedGroup(binding, groups) {
    const original = binding.parent.deref();
    const live = groups.find(
      (entry) => entry.parent === original && coreSignature(entry) === binding.groupCores,
    );
    if (live) {
      binding.groupBase = live.base;
      return live;
    }
    const byPath = groups.filter((entry) => entry.base === binding.groupBase);
    if (byPath.length > 0) {
      return byPath.find((entry) => coreSignature(entry) === binding.groupCores) ?? null;
    }
    const same = groups.filter((entry) => coreSignature(entry) === binding.groupCores);
    if (same.length !== 1) return null;
    binding.groupBase = same[0].base;
    binding.parent = new WeakRef(same[0].parent);
    return same[0];
  }

  function lookupLearnedBindings(panel, snapshot) {
    const groups = groupsForPanel(panel, snapshot.groups);
    const bindings = learnedBindings.get(slotKey(panel));
    return (candidate) => {
      for (const binding of bindings?.get(candidate.source) ?? []) {
        const group = learnedGroup(binding, groups);
        const bound = group ? learnedState(binding.mapping, candidate, group) : undefined;
        if (!bound) continue;
        return {
          identity: bound.identity,
          groupBase: binding.groupBase,
          button: group.buttons.find((entry) => entry.full === candidate.full)?.element,
        };
      }
      return null;
    };
  }

  function captureClick(clicked) {
    const snapshot = readSnapshot();
    const group = snapshot.groups.find((entry) =>
      entry.buttons.some((button) => button.element === clicked),
    );
    const button = group?.buttons.find((entry) => entry.element === clicked);
    if (!group || !button) return;
    pendingClick = {
      groupBase: group.base,
      groupCores: coreSignature(group),
      clicked: groupName(group, button.full),
      before: snapshot.panels.map((panel) => {
        const matches = staticMatches(panel, snapshot);
        const first = panel.candidates[0];
        if (
          panel.explicit &&
          panel.id &&
          first?.source === "heading" &&
          first.full === button.full &&
          ownsButton(panel, clicked)
        ) {
          panelHeadings.set(first.element, first.full);
        }
        return {
          slot: slotKey(panel),
          candidates: panel.candidates.map(({ source, full }, index) => ({
            source,
            full,
            group: matches[index]?.groupBase ?? "",
          })),
        };
      }),
    };
    return pendingClick;
  }

  function relations(title, group) {
    const core = coreName(title.full);
    const out = [];
    for (const button of group.buttons) {
      if (
        button.full === title.full ||
        (button.core && button.core === core && groupName(group, button.full) === core)
      ) {
        out.push({ button, exact: true, remainder: "" });
      } else if (button.core && core.startsWith(button.core)) {
        out.push({ button, exact: false, remainder: core.slice(button.core.length) });
      }
    }
    return out;
  }

  function preferredRelation(title, group) {
    const all = relations(title, group);
    const exact = all.filter((entry) => entry.exact);
    if (exact.length > 0) {
      return exact.length === 1
        ? exact[0]
        : (exact.find((entry) => entry.button.full === title.full) ?? null);
    }
    const shortest = Math.min(...all.map((entry) => entry.remainder.length));
    const longest = all.filter((entry) => entry.remainder.length === shortest);
    return longest.length === 1 ? longest[0] : null;
  }

  const relationHolds = (from, to, clicked, group) =>
    from.button !== to.button &&
    groupName(group, to.button.full) === clicked &&
    from.exact === to.exact &&
    (from.exact || (from.remainder !== "" && from.remainder === to.remainder));

  function twoStateEvidence(before, after, group, clicked) {
    const from = preferredRelation(before, group);
    const to = preferredRelation(after, group);
    if (!from || !to || !relationHolds(from, to, clicked, group)) return false;
    const pairs = new Set();
    for (const left of relations(before, group)) {
      for (const right of relations(after, group)) {
        if (relationHolds(left, right, clicked, group)) {
          pairs.add(`${left.button.full}\n${right.button.full}`);
        }
      }
    }
    return pairs.size === 1;
  }

  function confirmEligibleBindings(snapshot, staticViews, pending) {
    const group = snapshot.groups.find((entry) => entry.base === pending.groupBase);
    if (!group || coreSignature(group) !== pending.groupCores) return;
    if (
      snapshot.activeControls.some((control) =>
        group.buttons.some(
          (button) =>
            button.element === control.element && groupName(group, button.full) === pending.clicked,
        ),
      )
    )
      return;
    const confirmed = [];
    for (const panel of snapshot.panels) {
      const prior = pending.before.find((entry) => entry.slot === slotKey(panel));
      if (!prior || groupsForPanel(panel, [group]).length === 0) continue;
      const current = staticViews.get(panel);
      const evidence = [];
      panel.candidates.forEach((after, index) => {
        const before = prior.candidates.find((entry) => entry.source === after.source);
        // Only a candidate that no switch group resolves statically can be learned.
        if (!before || before.full === after.full || before.group || current[index]) return;
        if (twoStateEvidence(before, after, group, pending.clicked)) {
          evidence.push({ source: after.source, before: before.full, after: after.full });
        }
      });
      if (evidence.length > 0) confirmed.push({ panel, evidence });
    }
    if (confirmed.length === 0) return;
    for (const { panel, evidence } of confirmed) {
      const slot = slotKey(panel);
      const bySource = learnedBindings.get(slot) ?? new Map();
      learnedBindings.set(slot, bySource);
      for (const item of evidence) {
        const bindings = bySource.get(item.source) ?? [];
        bySource.set(item.source, bindings);
        let binding =
          bindings.find(
            (entry) =>
              entry.parent.deref() === group.parent && entry.groupCores === pending.groupCores,
          ) ??
          bindings.find(
            (entry) => entry.groupBase === group.base && entry.groupCores === pending.groupCores,
          );
        if (!binding) {
          binding = {
            parent: new WeakRef(group.parent),
            groupBase: group.base,
            groupCores: pending.groupCores,
            mapping: new Map(),
          };
          bindings.push(binding);
        } else {
          binding.groupBase = group.base;
          binding.parent = new WeakRef(group.parent);
        }
        const identity = preferredRelation({ full: item.after }, group)?.exact
          ? groupName(group, item.after)
          : coreName(item.after) || item.after;
        // The state reported before this click keeps its identity; only the new state is named.
        // Both reads and writes resolve a counted variant through its core first, so leaving a
        // view whose title carries a count never replaces its learned identity with an empty one.
        const beforeState = learnedState(
          binding.mapping,
          {
            full: item.before,
            core: coreName(item.before),
          },
          group,
        );
        const afterState = learnedState(
          binding.mapping,
          {
            full: item.after,
            core: coreName(item.after),
          },
          group,
        );
        binding.mapping.set(item.before, beforeState ?? { identity: [], labels: [] });
        binding.mapping.set(item.after, afterState ?? { identity: [identity], labels: [identity] });
      }
    }
    pendingClick = null;
  }

  function dimensionRank(dim, activeControls, panel, heading) {
    if (activeControls.some((control) => control.element === dim.button)) return 0;
    const candidate = panel.candidates[dim.index];
    // Only a reference to the local heading itself ranks like the heading.
    return candidate?.source === "heading" ||
      (candidate?.source === "labelledBy" && candidate?.element === heading)
      ? 1
      : 2;
  }

  function mergeDimensions(entries, activeControls, panel) {
    const winners = new Map();
    const heading = panelHeading(panel.element);
    for (const entry of entries) {
      for (const dim of entry ?? []) {
        const rank = dimensionRank(dim, activeControls, panel, heading);
        const current = winners.get(dim.groupBase);
        if (!current || rank < current.rank) winners.set(dim.groupBase, { ...dim, rank });
      }
    }
    return [...winners.values()].sort((left, right) => left.index - right.index);
  }

  // A replacement at the old path invalidates the binding. Multiple possible successors
  // cannot establish a new binding, but do not invalidate the last confirmed view.
  function withConfirmedIdentity(panel, dims, snapshot) {
    const slot = slotKey(panel);
    const names = panel.candidates.map(({ source, full }) => [source, full]);
    const key = JSON.stringify(names);
    const cores = JSON.stringify(names.map(([source, full]) => [source, coreName(full) || full]));
    const states = confirmedIdentities.get(slot) ?? new Map();
    const available = groupsForPanel(panel, snapshot.groups);
    let previous = states.get(key);
    if (!previous) {
      const matches = [...states.values()].filter((state) => state.cores === cores && state.unique);
      if (new Set(matches.map((state) => JSON.stringify(state.dims))).size === 1)
        previous = matches[0];
    }
    for (const remembered of previous?.dims ?? []) {
      if (knownGroups.get(remembered.groupBase) !== remembered.signature) continue;
      if (available.some((group) => group.base === remembered.groupBase)) continue;
      if (available.filter((group) => group.signature === remembered.signature).length === 1)
        continue;
      if (dims.some((dim) => dim.index === remembered.index)) continue;
      dims.push({ ...remembered, button: undefined });
    }
    dims.sort((left, right) => left.index - right.index);
    if (dims.length === 0) return dims;
    confirmedIdentities.set(slot, states);
    states.delete(key);
    states.set(key, {
      cores,
      unique: dims.every(({ identity }) => coreName(identity) === identity),
      dims: dims.map(({ index, source, identity, groupBase }) => ({
        index,
        source,
        identity,
        groupBase,
        signature: knownGroups.get(groupBase),
      })),
    });
    if (states.size > CONFIRMED_STATES_PER_SLOT) states.delete(states.keys().next().value);
    return dims;
  }

  const escapeSignaturePart = (value) => String(value).replace(/[|@]/g, (char) => `\\${char}`);

  function resolvePanel(panel, dims, groups) {
    const identity = [...new Set(dims.map((dim) => dim.identity))];
    const labels = [];
    panel.candidates.forEach((candidate, index) => {
      const own = dims.filter((dim) => dim.index === index);
      for (const dim of own) {
        if (!labels.some((label) => label.text === dim.identity)) {
          labels.push({ text: dim.identity, exact: true });
        }
      }
      if (own.length === 0 && index === 0 && (panel.explicit || panel.exclusive)) {
        const initial = candidate.source === "heading" && panelHeadings.get(candidate.element);
        labels.push({ text: initial || candidate.core || candidate.full, exact: false });
      } else if (
        own.length === 0 &&
        candidate.source === "heading" &&
        /[（(【[]/u.test(candidate.core) &&
        groups.some((group) =>
          group.buttons.some(
            (button) => button.full === candidate.full && ownsButton(panel, button.element),
          ),
        )
      ) {
        labels.push({ text: candidate.core, exact: true });
      }
    });
    const parts = identity.map(escapeSignaturePart);
    const first = panel.candidates[0];
    const signature = panel.id
      ? [escapeSignaturePart(panel.id), ...parts].join("|")
      : parts.length > 0
        ? `${parts.join("|")}@${escapeSignaturePart(panel.base)}`
        : first
          ? `${escapeSignaturePart(first.core || first.full)}@${escapeSignaturePart(panel.base)}`
          : escapeSignaturePart(panel.base);
    return { identity, labels, signature, dims };
  }

  function canonicalPageHeading(snapshot, views) {
    const heading = snapshot.heading;
    if (!heading) return "";
    const panel = [...snapshot.panels]
      .reverse()
      .find((entry) => isNodeInside(heading, entry.element));
    const index = panel
      ? panel.candidates.findIndex((candidate) => candidate.element === heading)
      : -1;
    const dim =
      index === -1 ? undefined : views.get(panel).dims.find((entry) => entry.index === index);
    if (dim) return dim.identity;
    const text = panelHeadings.get(heading) || collapse(heading.textContent, HEADING_TEXT_LENGTH);
    return coreName(text) || text;
  }

  function canonicalActiveControls(snapshot, headingText) {
    return [
      ...snapshot.activeControls.map((control) => ({
        element: control.element,
        text: control.label,
        exact: true,
        solo: control.solo,
      })),
      {
        element: snapshot.heading,
        text: headingText.slice(0, CONTROL_TEXT_LENGTH),
        exact: false,
      },
    ]
      .filter((entry) => entry.element && entry.text)
      .sort((a, b) => {
        if (a.element === b.element) return 0;
        const position = a.element.compareDocumentPosition(b.element);
        if (position & DOCUMENT_POSITION_DISCONNECTED) return 0;
        return position & DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
      })
      .map(({ text, exact, solo }) => ({ text, exact, solo: solo ?? false }));
  }

  function serializeState(snapshot, activeLabels, views, headingText) {
    const signatures = (flag) => [
      ...new Set(
        snapshot.panels.filter((panel) => panel[flag]).map((panel) => views.get(panel).signature),
      ),
    ];
    const explicitPanels = signatures("explicit");
    const merged = [...new Set([...explicitPanels, ...signatures("plain")])];
    const navPanels = merged.length > 0 ? merged : headingText ? [headingText] : [];
    return JSON.stringify(
      snapshot.hash || activeLabels.length > 0 || explicitPanels.length > 0
        ? ["nav", snapshot.hash, activeLabels, navPanels]
        : ["view", signatures("plain"), headingText],
    );
  }

  // An explicit active control is an exact part: a page title that merely contains its name
  // never absorbs it, while plain context names keep merging by containment.
  function pushLabel(parts, label) {
    if (label.exact) {
      const existing = parts.find((part) => part.text === label.text);
      if (existing) existing.exact = true;
      else parts.push({ text: label.text, exact: true });
      return;
    }
    if (parts.some((part) => part.text.includes(label.text))) return;
    const broader = parts.findIndex((part) => !part.exact && label.text.includes(part.text));
    if (broader === -1) parts.push({ text: label.text, exact: false });
    else parts[broader] = { text: label.text, exact: false };
  }

  function composeResolvedLabel(contextLabels, views, limit) {
    const parts = [];
    for (const label of contextLabels) {
      if (label.exact && parts.some((part) => part.exact && part.text === label.text))
        parts.push(label);
      else pushLabel(parts, label);
    }
    for (const view of views) {
      for (const label of view.labels) pushLabel(parts, label);
    }
    const joined = parts.map(({ text }) => text).join(" / ");
    if (joined.length <= limit) return joined;
    const active = contextLabels.filter(({ exact }) => exact);
    if (!active.length) return joined.slice(0, limit);
    // Single-select switches name the view; when the label does not fit, multi-select toggles yield.
    const solo = active.filter((entry) => entry.solo);
    const focus = solo.length > 0 ? solo : active;
    // Many active controls would shrink each share below a readable length; the caller's slice bounds the whole label.
    const budget = Math.max(Math.floor((limit + 3) / focus.length) - 3, MIN_ACTIVE_LABEL_BUDGET);
    const priority = focus.map(({ text }) =>
      text.length <= budget ? text : "…" + text.slice(1 - budget),
    );
    for (const { text } of parts) {
      if (
        !active.some((entry) => entry.text === text) &&
        [...priority, text].join(" / ").length <= limit
      )
        priority.push(text);
    }
    return priority.join(" / ");
  }

  const compactStateKey = (key) => {
    if (key.length <= STATE_KEY_BUDGET) return key;
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return key.slice(0, STATE_KEY_BUDGET) + ":" + hash.toString(16).padStart(8, "0");
  };

  function computeState() {
    const snapshot = readSnapshot();
    const staticViews = resolveStaticDimensions(snapshot);
    if (pendingClick) confirmEligibleBindings(snapshot, staticViews, pendingClick);
    const views = new Map();
    for (const panel of snapshot.panels) {
      const learned = lookupLearnedBindings(panel, snapshot);
      const dims = mergeDimensions(
        staticViews.get(panel).map((match, index) => {
          if (match) return [match];
          const bound = learned(panel.candidates[index]);
          return bound
            ? bound.identity.map((identity) => ({
                index,
                source: panel.candidates[index].source,
                identity,
                groupBase: bound.groupBase,
                button: bound.button,
              }))
            : null;
        }),
        snapshot.activeControls,
        panel,
      );
      views.set(
        panel,
        resolvePanel(panel, withConfirmedIdentity(panel, dims, snapshot), snapshot.groups),
      );
    }
    const headingText = canonicalPageHeading(snapshot, views);
    const controls = canonicalActiveControls(snapshot, headingText);
    const activeLabels = snapshot.activeControls.map((control) => control.label);
    const stateKey = compactStateKey(serializeState(snapshot, activeLabels, views, headingText));
    const ordered = [...snapshot.panels].sort(
      (a, b) => panelDepth(a.element) - panelDepth(b.element),
    );
    const hashText = displayHash(snapshot.hash);
    const hashTag = hashText ? "#" + hashText.slice(0, 32) : "";
    const labelBudget = LABEL_MAX_LENGTH - (hashTag ? hashTag.length + 1 : 0);
    const baseLabel = composeResolvedLabel(
      controls,
      ordered.map((panel) => views.get(panel)),
      labelBudget,
    )
      .slice(0, labelBudget)
      .trimEnd();
    // A page with several named panels must still identify its fragment. Only the primary active
    // control can stand in for that fragment when the control's whole name is in the rendered label.
    const hashCovered =
      baseLabel === hashText ||
      (controls.find(({ exact }) => exact)?.text === hashText &&
        baseLabel.split(" / ").includes(hashText));
    const stateLabel = !hashTag
      ? baseLabel
      : !baseLabel
        ? hashTag
        : hashCovered
          ? baseLabel
          : baseLabel + " " + hashTag;
    const root = document.documentElement;
    return {
      stateKey,
      stateLabel,
      hash: snapshot.hash,
      pageWidth: Math.round(window.innerWidth),
      pageHeight: Math.ceil(root.getBoundingClientRect().height || root.scrollHeight),
    };
  }

  function sendState(state) {
    sent = state;
    window.parent.postMessage(
      { jsonrpc: "2.0", method: PROTOTYPE_PAGE_STATE_METHOD, params: { state } },
      "*",
    );
  }

  function reportIfChanged() {
    const state = computeState();
    if (
      sent &&
      sent.stateKey === state.stateKey &&
      sent.stateLabel === state.stateLabel &&
      sent.pageWidth === state.pageWidth &&
      sent.pageHeight === state.pageHeight
    ) {
      return;
    }
    sendState(state);
  }

  function selectorFor(target) {
    if (target === document.body) return "body";
    const parts = [];
    for (let node = target; node && node !== document.body && parts.length < 6;) {
      const id = node.getAttribute("id");
      const testId = node.getAttribute("data-testid");
      const tag = node.tagName.toLowerCase();
      if (id && SAFE_ID.test(id)) {
        parts.unshift("#" + id);
        break;
      }
      if (testId && SAFE_TEST_ID.test(testId)) {
        parts.unshift(`${tag}[data-testid="${testId}"]`);
        break;
      }
      const sameTag = node.parentElement
        ? [...node.parentElement.children].filter((sibling) => sibling.tagName === node.tagName)
        : [];
      parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(node) + 1})` : tag);
      node = node.parentElement;
    }
    return parts.join(" > ").slice(0, 180);
  }

  function visibleHeadingText(elements) {
    for (const element of elements) {
      const text = collapse(element.textContent, 60);
      if (text && isInActiveView(element)) return text;
    }
    return "";
  }

  function sectionTitleFor(target) {
    const own = visibleHeadingText(target.querySelectorAll(HEADING_SELECTOR));
    if (own) return own;
    const parent = target.parentElement;
    if (!parent) return "";
    const siblingHeading = visibleHeadingText(
      parent.querySelectorAll(":scope > h1, :scope > h2, :scope > h3, :scope > h4"),
    );
    if (siblingHeading) return siblingHeading;
    const previous = target.previousElementSibling;
    if (!previous) return "";
    return visibleHeadingText(
      previous.matches("h1, h2, h3, h4") ? [previous] : previous.querySelectorAll("h1, h2, h3, h4"),
    );
  }

  function elementAt(x, y) {
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
    return (
      document
        .elementsFromPoint(x - window.scrollX, y - window.scrollY)
        .find((element) => !UNMARKED_TAGS.has(element.tagName) && isInActiveView(element)) ?? null
    );
  }

  function readPoint(value) {
    if (typeof value !== "object" || value === null) return null;
    return Number.isFinite(value.x) && Number.isFinite(value.y) ? { x: value.x, y: value.y } : null;
  }

  function pointDetail(point, state) {
    const centerX = (point.x / 100) * state.pageWidth;
    const centerY = (point.y / 100) * state.pageHeight;
    const weights = new Map();
    for (const [dx, dy] of POINT_SAMPLE_OFFSETS) {
      const hit = elementAt(centerX + dx, centerY + dy);
      if (hit) weights.set(hit, (weights.get(hit) ?? 0) + 1);
    }
    const hit = heaviest(weights);
    if (!hit) return EMPTY_DETAIL;
    const closest = hit.closest(POINT_TARGET_SELECTOR) ?? hit;
    const target = isInActiveView(closest) ? closest : hit;
    let text = ownText(target, POINT_TEXT_LENGTH);
    const row = target.closest("tr");
    if (row && text.length < CONTROL_TEXT_LENGTH) {
      const rowText = ownText(row, ROW_TEXT_LENGTH);
      if (rowText && rowText !== text) {
        text = collapse([text, rowText].filter(Boolean).join(" | "), ROW_TEXT_LENGTH);
      }
    }
    return {
      selector: selectorFor(target),
      tag: target.tagName.toLowerCase(),
      sectionTitle: sectionTitleFor(target.closest(SEMANTIC_SELECTOR) ?? target),
      text,
    };
  }

  function overlapsRect(bounds, rect) {
    const right = rect.left + rect.width;
    const bottom = rect.top + rect.height;
    return (
      bounds.right - window.scrollX > rect.left &&
      bounds.left - window.scrollX < right &&
      bounds.bottom - window.scrollY > rect.top &&
      bounds.top - window.scrollY < bottom
    );
  }

  function centerInRect(bounds, rect) {
    const cx = (bounds.left + bounds.right) / 2 - window.scrollX;
    const cy = (bounds.top + bounds.bottom) / 2 - window.scrollY;
    return (
      cx >= rect.left &&
      cx <= rect.left + rect.width &&
      cy >= rect.top &&
      cy <= rect.top + rect.height
    );
  }

  function boxText(target, rect) {
    const rows = [...target.querySelectorAll(ROW_SELECTOR)].filter(
      (row) => isInActiveView(row) && overlapsRect(row.getBoundingClientRect(), rect),
    );
    const rowText = rows
      .map((row) => ownText(row, POINT_TEXT_LENGTH))
      .filter(Boolean)
      .join(" ");
    if (rowText) return collapse(rowText, BOX_TEXT_LENGTH);

    const walker = document.createTreeWalker(target, SHOW_TEXT_NODES);
    const texts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || !isInActiveView(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (!centerInRect(range.getBoundingClientRect(), rect)) continue;
      const text = collapse(node.nodeValue, 80);
      if (text && !texts.includes(text)) texts.push(text);
    }
    return collapse(texts.join(" "), BOX_TEXT_LENGTH);
  }

  function boxDetail(box, state) {
    const left = (box.x / 100) * state.pageWidth;
    const top = (box.y / 100) * state.pageHeight;
    const width = Math.max((box.w / 100) * state.pageWidth, 4);
    const height = Math.max((box.h / 100) * state.pageHeight, 4);
    const weights = new Map();
    const rawWeights = new Map();
    for (let row = 0; row < 5; row++) {
      for (let column = 0; column < 5; column++) {
        const hit = elementAt(
          left + (width * (column + 0.5)) / 5,
          top + (height * (row + 0.5)) / 5,
        );
        if (!hit) continue;
        rawWeights.set(hit, (rawWeights.get(hit) ?? 0) + 1);
        const target = hit.closest(SEMANTIC_SELECTOR) ?? hit;
        weights.set(target, (weights.get(target) ?? 0) + 1);
      }
    }
    const rawTarget = rawWeights.size === 1 ? [...rawWeights.keys()][0] : undefined;
    const target =
      rawTarget && rawTarget !== document.body && rawTarget.matches(CONCRETE_TARGET_SELECTOR)
        ? rawTarget
        : (heaviest(weights) ?? document.body);
    return {
      selector: selectorFor(target),
      tag: target.tagName.toLowerCase(),
      sectionTitle: sectionTitleFor(target),
      text: boxText(target, { left, top, width, height }),
    };
  }

  function safeDetail(compute) {
    try {
      return compute();
    } catch {
      return EMPTY_DETAIL;
    }
  }

  const observer = new MutationObserver(() => {
    if (mutationTimer) return;
    mutationTimer = setTimeout(() => {
      mutationTimer = 0;
      reportIfChanged();
    }, MUTATION_THROTTLE_MS);
  });

  function observePage() {
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", observePage, { once: true });
      return;
    }
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  }

  document.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted) return;
      const clicked = event.composedPath().find((node) => node.matches?.(SWITCH_BUTTON_SELECTOR));
      // Any newer trusted click ends the previous one's chance to be confirmed; until then the
      // click stays eligible so a panel that updates after the click still counts.
      pendingClick = null;
      setTimeout(() => reportIfChanged(), 0);
      const pending = clicked ? captureClick(clicked) : null;
      if (!pending) return;
      // Past this window a change is no longer the click's doing.
      setTimeout(() => {
        if (pendingClick !== pending) return;
        // Include DOM changes queued within the window even when the throttled report is still pending.
        if (mutationTimer) {
          clearTimeout(mutationTimer);
          mutationTimer = 0;
          reportIfChanged();
        }
        pendingClick = null;
      }, CLICK_CONFIRM_WINDOW_MS);
    },
    true,
  );
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (data?.jsonrpc !== "2.0") return;
    if (data.method === PROTOTYPE_REPORT_STATE_METHOD) {
      sendState(computeState());
      return;
    }
    const requestId = data.params?.requestId;
    const box = data.params?.box;
    if (
      data.method !== PROTOTYPE_INSPECT_METHOD ||
      typeof requestId !== "string" ||
      !requestId ||
      requestId.length > 80 ||
      !box ||
      ![box.x, box.y, box.w, box.h].every(Number.isFinite)
    ) {
      return;
    }
    const rawPoint = data.params?.point;
    const point = readPoint(rawPoint);
    if (point === null && rawPoint !== undefined) return;
    const state = computeState();
    sent = state;
    const pageSize = data.params.pageSize;
    const basis =
      typeof pageSize === "object" &&
      pageSize !== null &&
      Number.isFinite(pageSize.width) &&
      Number.isFinite(pageSize.height) &&
      pageSize.width > 0 &&
      pageSize.width <= 100000 &&
      pageSize.height > 0 &&
      pageSize.height <= 100000
        ? { pageWidth: pageSize.width, pageHeight: pageSize.height }
        : { pageWidth: state.pageWidth, pageHeight: state.pageHeight };
    window.parent.postMessage(
      {
        jsonrpc: "2.0",
        method: PROTOTYPE_INSPECT_RESULT_METHOD,
        params: {
          requestId,
          state,
          detail: safeDetail(() => (point ? pointDetail(point, basis) : boxDetail(box, basis))),
        },
      },
      "*",
    );
  });
  window.addEventListener("load", reportIfChanged);
  window.addEventListener("hashchange", reportIfChanged);
  window.addEventListener("popstate", reportIfChanged);
  for (const type of ["transitionend", "transitioncancel", "animationend", "animationcancel"]) {
    window.addEventListener(type, reportIfChanged, { passive: true });
  }
  observePage();
  reportIfChanged();
}
