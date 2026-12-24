import type { GitPanelCommit, GitPanelFile, GitPanelRef } from "@t3tools/contracts/gitCommitPanel";

export const REMOTE_REFS = "refs/remotes/";

export const isObjectId = (value: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

export interface ParsedGitPanelStatus {
  readonly branch: string | null;
  readonly head: string | null;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly files: Array<Pick<GitPanelFile, "path" | "group" | "change">>;
  readonly index: Array<readonly string[]>;
}

export interface GitPanelLineStats {
  readonly added: number | null;
  readonly removed: number | null;
}

export function parseStatus(stdout: string): ParsedGitPanelStatus {
  let head: string | null = null;
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: Array<Pick<GitPanelFile, "path" | "group" | "change">> = [];
  const index: Array<readonly string[]> = [];
  for (const record of stdout.split("\0")) {
    if (record.startsWith("# branch.oid ")) {
      const value = record.slice(13);
      head = isObjectId(value) ? value : null;
    } else if (record.startsWith("# branch.head ")) {
      const value = record.slice(14);
      branch = value === "(detached)" ? null : value;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice(18);
    } else if (record.startsWith("# branch.ab ")) {
      const counts = /^\+(\d+) -(\d+)$/.exec(record.slice(12));
      ahead = Number(counts?.[1] ?? 0);
      behind = Number(counts?.[2] ?? 0);
    } else if (record.startsWith("? ")) {
      files.push({ path: record.slice(2), group: "untracked", change: "?" });
    } else if (record.startsWith("1 ")) {
      const fields = record.split(" ", 8);
      const name = record.slice(fields.join(" ").length + 1);
      const [x, y] = fields[1] ?? "..";
      if (x && x !== ".") {
        files.push({ path: name, group: "staged", change: x });
        index.push([name, x, fields[4] ?? "", fields[7] ?? ""]);
      }
      if (y && y !== ".") files.push({ path: name, group: "unstaged", change: y });
    } else if (record.startsWith("u ")) {
      const fields = record.split(" ", 10);
      const name = record.slice(fields.join(" ").length + 1);
      files.push({ path: name, group: "conflict", change: fields[1] ?? "U" });
      index.push([name, ...fields.slice(1, 6), ...fields.slice(7)]);
    }
  }
  return { branch, head, upstream, ahead, behind, files, index };
}

export function parseStats(stdout: string): Map<string, GitPanelLineStats> {
  const stats = new Map<string, GitPanelLineStats>();
  for (const record of stdout.split("\0")) {
    const [added, removed] = record.split("\t", 2);
    if (added === undefined || removed === undefined) continue;
    const name = record.slice(added.length + removed.length + 2);
    if (/^(?:\d+|-)\t(?:\d+|-)\t/.test(record)) {
      stats.set(name, {
        added: added === "-" ? null : Number(added),
        removed: removed === "-" ? null : Number(removed),
      });
    }
  }
  return stats;
}

export function parseRemotes(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function resolveRemoteTrackingBranch(
  ref: string,
  remotes: ReadonlyArray<string>,
): { readonly remoteName: string; readonly remoteBranch: string } | null {
  if (!ref.startsWith(REMOTE_REFS)) return null;
  const shortRef = ref.slice(REMOTE_REFS.length);
  let bestRemote: string | null = null;
  for (const remote of remotes) {
    if (
      remote.length > 0 &&
      shortRef.startsWith(`${remote}/`) &&
      shortRef.length > remote.length + 1 &&
      (bestRemote === null || remote.length > bestRemote.length)
    ) {
      bestRemote = remote;
    }
  }
  if (bestRemote === null) return null;
  return {
    remoteName: bestRemote,
    remoteBranch: shortRef.slice(bestRemote.length + 1),
  };
}

function parseUpstreamTrack(track: string | undefined) {
  if (!track) return undefined;
  const ahead = Number(/\bahead (\d+)\b/.exec(track)?.[1] ?? 0);
  const behind = Number(/\bbehind (\d+)\b/.exec(track)?.[1] ?? 0);
  return ahead > 0 || behind > 0
    ? { ...(ahead > 0 ? { ahead } : {}), ...(behind > 0 ? { behind } : {}) }
    : undefined;
}

export function parseRefs(stdout: string, remotes?: ReadonlyArray<string>): GitPanelRef[] {
  const refs: GitPanelRef[] = [];
  const defaultRefs = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const [name, oid, symref, track] = line.split("\0");
    if (!name || !oid || !isObjectId(oid)) continue;
    if (!symref) {
      const counts = name.startsWith("refs/heads/") ? parseUpstreamTrack(track) : undefined;
      refs.push({
        name,
        oid,
        ...(remotes !== undefined && name.startsWith(REMOTE_REFS)
          ? { canFetch: resolveRemoteTrackingBranch(name, remotes) !== null }
          : {}),
        ...counts,
      });
    } else if (name.startsWith(REMOTE_REFS) && name.endsWith("/HEAD")) {
      defaultRefs.add(symref);
    }
  }
  return defaultRefs.size === 0
    ? refs
    : refs.toSorted((a, b) => Number(defaultRefs.has(b.name)) - Number(defaultRefs.has(a.name)));
}

export function parseLog(
  stdout: string,
  limit: number,
): { readonly commits: GitPanelCommit[]; readonly more: boolean } {
  const fields = stdout.split("\0");
  const commits: GitPanelCommit[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [oid = "", parents = "", author = "", date = "", subject = ""] = fields.slice(i, i + 5);
    if (isObjectId(oid)) {
      commits.push({
        oid,
        parents: parents.split(" ").filter(isObjectId),
        author,
        date,
        subject,
      });
    }
  }
  return { commits: commits.slice(0, limit), more: commits.length > limit };
}

export function countUntrackedLines(bytes: Uint8Array): GitPanelLineStats {
  if (bytes.length === 0) return { added: 0, removed: 0 };
  let newlines = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0) return { added: null, removed: null };
    if (byte === 0x0a) newlines += 1;
  }
  const added = bytes[bytes.length - 1] === 0x0a ? newlines : newlines + 1;
  return { added, removed: 0 };
}
