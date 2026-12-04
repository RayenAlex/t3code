import { assert, describe, it } from "@effect/vitest";

import {
  countUntrackedLines,
  isObjectId,
  parseLog,
  parseRefs,
  parseRemotes,
  parseStats,
  parseStatus,
  resolveRemoteTrackingBranch,
} from "./gitPanelParsing.ts";

const SHA1_A = "a".repeat(40);
const SHA1_B = "b".repeat(40);
const SHA256_A = "c".repeat(64);

describe("gitPanelParsing", () => {
  it("validates SHA-1 and SHA-256 object IDs", () => {
    assert.isTrue(isObjectId(SHA1_A));
    assert.isTrue(isObjectId(SHA256_A));
    assert.isFalse(isObjectId("short"));
    assert.isFalse(isObjectId("(initial)"));
    assert.isFalse(isObjectId("g".repeat(40)));
  });

  it("parses porcelain v2 status records including detached head, conflicts, and spaces in names", () => {
    const stdout = [
      `# branch.oid ${SHA1_A}`,
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +3 -1",
      `1 MM N... 100644 100644 100644 ${SHA1_A} ${SHA1_B} dir/file with spaces.txt`,
      `u UU N... 100644 100644 100644 100644 ${SHA1_A} ${SHA1_B} ${SHA1_A} conflicted file.txt`,
      "? new file.md",
      "",
    ].join("\0");

    const parsed = parseStatus(stdout);
    assert.strictEqual(parsed.head, SHA1_A);
    assert.strictEqual(parsed.branch, "main");
    assert.strictEqual(parsed.upstream, "origin/main");
    assert.strictEqual(parsed.ahead, 3);
    assert.strictEqual(parsed.behind, 1);
    assert.deepEqual(parsed.files, [
      { path: "dir/file with spaces.txt", group: "staged", change: "M" },
      { path: "dir/file with spaces.txt", group: "unstaged", change: "M" },
      { path: "conflicted file.txt", group: "conflict", change: "UU" },
      { path: "new file.md", group: "untracked", change: "?" },
    ]);
    assert.strictEqual(parsed.index.length, 2);

    const detached = parseStatus("# branch.oid (initial)\0# branch.head (detached)\0");
    assert.isNull(detached.head);
    assert.isNull(detached.branch);
  });

  it("parses numstat records including binary markers and paths with tabs", () => {
    const stdout = [
      "12\t4\tsrc/app.ts",
      "-\t-\tassets/logo.png",
      "not-a-stat-line",
      "3\t0\tweird\tname.txt",
      "",
    ].join("\0");

    const stats = parseStats(stdout);
    assert.deepEqual(stats.get("src/app.ts"), { added: 12, removed: 4 });
    assert.deepEqual(stats.get("assets/logo.png"), { added: null, removed: null });
    assert.deepEqual(stats.get("weird\tname.txt"), { added: 3, removed: 0 });
    assert.strictEqual(stats.size, 3);
  });

  it("parses refs and sorts remote default HEAD targets first", () => {
    const stdout = [
      `refs/heads/main\0${SHA1_A}\0`,
      `refs/remotes/fork/main\0${SHA1_A}\0`,
      `refs/remotes/origin/HEAD\0${SHA1_B}\0refs/remotes/origin/main`,
      `refs/remotes/origin/main\0${SHA1_B}\0`,
      `refs/remotes/origin/feature\0${SHA1_A}\0`,
      "refs/heads/broken\0not-an-oid\0",
    ].join("\n");

    const refs = parseRefs(stdout);
    assert.deepEqual(
      refs.map((ref) => ref.name),
      [
        "refs/remotes/origin/main",
        "refs/heads/main",
        "refs/remotes/fork/main",
        "refs/remotes/origin/feature",
      ],
    );

    const annotated = parseRefs(stdout, ["origin"]);
    assert.deepEqual(annotated, [
      { name: "refs/remotes/origin/main", oid: SHA1_B, canFetch: true },
      { name: "refs/heads/main", oid: SHA1_A },
      { name: "refs/remotes/fork/main", oid: SHA1_A, canFetch: false },
      { name: "refs/remotes/origin/feature", oid: SHA1_A, canFetch: true },
    ]);
  });

  it("parses configured remotes and resolves longest matching remote prefix", () => {
    const remotes = parseRemotes("origin\nteam\r\nteam/upstream\n\n");
    assert.deepEqual(remotes, ["origin", "team", "team/upstream"]);
    assert.deepEqual(resolveRemoteTrackingBranch("refs/remotes/origin/main", remotes), {
      remoteName: "origin",
      remoteBranch: "main",
    });
    assert.deepEqual(
      resolveRemoteTrackingBranch("refs/remotes/team/upstream/release/v1", remotes),
      {
        remoteName: "team/upstream",
        remoteBranch: "release/v1",
      },
    );
    assert.isNull(resolveRemoteTrackingBranch("refs/remotes/upstream/main", remotes));
    assert.isNull(resolveRemoteTrackingBranch("refs/remotes/origin/", remotes));
    assert.isNull(resolveRemoteTrackingBranch("refs/heads/main", remotes));
  });

  it("parses NUL-delimited log entries and respects the limit + more flag", () => {
    const stdout = [
      SHA1_A,
      `${SHA1_B} ${SHA256_A}`,
      "Alice",
      "2026-01-01T00:00:00Z",
      "Merge feature",
      SHA1_B,
      "",
      "Bob",
      "2025-12-31T00:00:00Z",
      "Initial commit",
      "",
    ].join("\0");

    const capped = parseLog(stdout, 1);
    assert.isTrue(capped.more);
    assert.deepEqual(capped.commits, [
      {
        oid: SHA1_A,
        parents: [SHA1_B, SHA256_A],
        author: "Alice",
        date: "2026-01-01T00:00:00Z",
        subject: "Merge feature",
      },
    ]);

    const full = parseLog(stdout, 5);
    assert.isFalse(full.more);
    assert.strictEqual(full.commits.length, 2);
  });

  it("counts untracked text lines and returns null stats for binary buffers", () => {
    const enc = new TextEncoder();
    assert.deepEqual(countUntrackedLines(new Uint8Array(0)), { added: 0, removed: 0 });
    assert.deepEqual(countUntrackedLines(enc.encode("single line")), { added: 1, removed: 0 });
    assert.deepEqual(countUntrackedLines(enc.encode("single line\n")), { added: 1, removed: 0 });
    assert.deepEqual(countUntrackedLines(enc.encode("one\ntwo\n")), { added: 2, removed: 0 });
    assert.deepEqual(countUntrackedLines(enc.encode("one\ntwo")), { added: 2, removed: 0 });
    assert.deepEqual(countUntrackedLines(enc.encode("a\r\nb\r\n")), { added: 2, removed: 0 });
    assert.deepEqual(countUntrackedLines(enc.encode("\n\n")), { added: 2, removed: 0 });
    assert.deepEqual(countUntrackedLines(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a])), {
      added: null,
      removed: null,
    });
  });
});
