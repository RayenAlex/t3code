import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import { createAntigravityLiveTurnUsageReader } from "./AntigravityLiveStepTelemetry.ts";

function varint(value: number): number[] {
  const bytes: number[] = [];
  do {
    const byte = value % 128;
    value = Math.floor(value / 128);
    bytes.push(byte + (value > 0 ? 128 : 0));
  } while (value > 0);
  return bytes;
}

const numberField = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const bytesField = (field: number, bytes: readonly number[]) => [
  ...varint(field * 8 + 2),
  ...varint(bytes.length),
  ...bytes,
];
const duration = (field: number, ms: number) =>
  bytesField(field, [
    ...numberField(1, Math.floor(ms / 1000)),
    ...numberField(2, (ms % 1000) * 1_000_000),
  ]);

function generation(output: number, reasoning: number, ttftMs: number, decodeMs?: number) {
  return Uint8Array.from(
    bytesField(1, [
      ...bytesField(4, [
        ...numberField(2, 1000),
        ...numberField(3, output),
        ...numberField(5, 200),
        ...numberField(9, reasoning),
      ]),
      ...duration(11, ttftMs),
      ...(decodeMs === undefined ? [] : duration(12, decodeMs)),
    ]),
  );
}

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-live-usage-" });
  const directory = path.join(profile, "antigravity-acp", "conversations");
  yield* fs.makeDirectory(directory, { recursive: true });
  return { fs, profile, directory, file: path.join(directory, "test-session.db") };
});

const openWalWriter = Effect.fnUntraced(function* (file: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const writes = yield* Queue.unbounded<string>();
  const acknowledgments = yield* Queue.unbounded<string>();
  // A separate process models agy's writer and avoids sharing SQLite's in-process WAL index.
  const program = `
    import { DatabaseSync } from "node:sqlite";
    import { createInterface } from "node:readline";
    using db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    const insert = db.prepare("INSERT INTO gen_metadata VALUES (?, ?)");
    for await (const line of createInterface({ input: process.stdin })) {
      const [idx, payload] = JSON.parse(line);
      insert.run(idx, Uint8Array.from(payload));
      console.log("inserted");
    }
  `;
  const child = yield* spawner.spawn(
    ChildProcess.make(process.execPath, ["--input-type=module", "-e", program, file], {
      stdin: Stream.fromQueue(writes).pipe(Stream.encodeText),
    }),
  );
  yield* child.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach((line) => Queue.offer(acknowledgments, line)),
    Effect.forkScoped,
  );
  return Effect.fnUntraced(function* (idx: number, bytes: Uint8Array) {
    yield* Queue.offer(writes, `${JSON.stringify([idx, Array.from(bytes)])}\n`);
    assert.equal(yield* Queue.take(acknowledgments), "inserted");
  });
});

it.effect("isolates a turn baseline, reads WAL changes, and filters decode noise in pairs", () =>
  Effect.gen(function* () {
    const { fs, profile, file } = yield* fixture;
    const append = yield* openWalWriter(file);
    yield* append(5, generation(900, 500, 2000, 3000));
    const read = yield* createAntigravityLiveTurnUsageReader(profile, "test-session");
    assert.isDefined(read);
    const before = yield* fs.readFile(file);
    yield* append(6, generation(524, 309, 4670, 3057));
    const walBefore = yield* fs.readFile(`${file}-wal`);
    const shmBefore = yield* fs.readFile(`${file}-shm`);
    assert.deepEqual(yield* read!, {
      outputTokens: 524,
      reasoningOutputTokens: 309,
      usedTokens: 1724,
      liveDecode: { outputTokens: 524, decodeMs: 3057 },
    });
    assert.deepEqual(yield* fs.readFile(file), before);
    assert.deepEqual(yield* fs.readFile(`${file}-wal`), walBefore);
    assert.deepEqual(yield* fs.readFile(`${file}-shm`), shmBefore);

    using prepare = vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare");
    assert.isNull(yield* read!);
    assert.lengthOf(prepare.mock.calls, 0, "an unchanged DB/WAL fingerprint bypasses SQLite");

    yield* append(7, generation(713, 384, 4615, 4043));
    yield* append(8, generation(90, 35, 3573, 112));
    yield* append(9, generation(20, 0, 100, 99));
    yield* append(10, generation(1201, 0, 100, 120));
    yield* append(11, generation(40, 0, 100));
    yield* append(12, new Uint8Array([0x80]));
    yield* append(13, generation(0, 0, 100, 2000));
    assert.deepEqual(yield* read!, {
      outputTokens: 2588,
      reasoningOutputTokens: 728,
      usedTokens: 1200,
      liveDecode: { outputTokens: 1237, decodeMs: 7100 },
    });
    const nextTurn = yield* createAntigravityLiveTurnUsageReader(profile, "test-session");
    assert.isNull(yield* nextTurn!);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("handles missing files and tables and degrades silently on damaged databases", () =>
  Effect.gen(function* () {
    const { fs, profile, directory, file } = yield* fixture;
    assert.isUndefined(yield* createAntigravityLiveTurnUsageReader(profile, "../test-session"));
    const read = yield* createAntigravityLiveTurnUsageReader(profile, "test-session");
    assert.isNull(yield* read!);
    assert.deepEqual(yield* fs.readDirectory(directory), []);

    {
      using db = new NodeSqlite.DatabaseSync(file);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE other (idx INTEGER PRIMARY KEY)");
    }
    assert.isNull(yield* read!);
    const readBeforeTable = yield* createAntigravityLiveTurnUsageReader(profile, "test-session");
    assert.deepEqual(yield* fs.readDirectory(directory), ["test-session.db"]);
    {
      using db = new NodeSqlite.DatabaseSync(file);
      db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
      db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(0, generation(24, 0, 200, 200));
    }
    const expected = {
      outputTokens: 24,
      reasoningOutputTokens: 0,
      usedTokens: 1224,
      liveDecode: { outputTokens: 24, decodeMs: 200 },
    };
    assert.deepEqual(yield* read!, expected);
    assert.deepEqual(yield* readBeforeTable!, expected);
    assert.deepEqual(yield* fs.readDirectory(directory), ["test-session.db"]);

    yield* fs.writeFileString(file, "not a SQLite database");
    assert.isNull(yield* read!);
    assert.isUndefined(yield* createAntigravityLiveTurnUsageReader(profile, "test-session"));
  }).pipe(Effect.provide(NodeServices.layer)),
);
