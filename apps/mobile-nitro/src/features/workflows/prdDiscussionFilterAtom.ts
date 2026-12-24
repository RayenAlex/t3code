import * as Atom from "effect/reactivity/Atom";

import type { IssueFilterMode } from "./prdDiscussion.ts";

export interface PrdDiscussionFilterState {
  readonly issueFilter: IssueFilterMode;
  readonly selectedIssueId: string | null;
  readonly onlyChangedMind: boolean;
}

export const DEFAULT_PRD_DISCUSSION_FILTER: PrdDiscussionFilterState = {
  issueFilter: "all",
  selectedIssueId: null,
  onlyChangedMind: false,
};

export const prdDiscussionFilterAtom = Atom.family((key: string) =>
  Atom.make<PrdDiscussionFilterState>(DEFAULT_PRD_DISCUSSION_FILTER).pipe(
    Atom.withLabel(`nitro-prd-discussion-filter:${key}`),
  ),
);

export function prdDiscussionFilterKey(environmentId: string, runId: string): string {
  return `${environmentId}\0${runId}`;
}
