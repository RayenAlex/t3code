import * as NodeModule from "node:module";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const GO_KEYRING_BASE64_PREFIX = "go-keyring-base64:";
const GO_KEYRING_HEX_PREFIX = "go-keyring-encoded:";
const WINDOWS_GO_KEYRING_TARGET = "gemini:antigravity";
const WIN32_CRED_TYPE_GENERIC = 1;
const WIN32_ERROR_NOT_FOUND = 1168;
const WIN64_POINTER_BYTES = 8;
const WIN64_CREDENTIALW_HEADER_BYTES = 48;
const WIN64_CREDENTIALW_BLOB_SIZE_OFFSET = 32;
const WIN64_CREDENTIALW_BLOB_PTR_OFFSET = 40;

export class AntigravityKeyringError extends Schema.TaggedError<
  AntigravityKeyringError,
  { readonly brand: unique symbol }
>()("AntigravityKeyringError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Could not read the Antigravity sign-in from the system keyring.";
  }
}

const requireExternal = NodeModule.createRequire(import.meta.url);

export function decodeGoKeyringSecret(secret: ArrayLike<number>): string {
  const text = new TextDecoder().decode(Uint8Array.from(secret));
  if (text.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    return Buffer.from(text.slice(GO_KEYRING_BASE64_PREFIX.length), "base64").toString("utf8");
  }
  if (text.startsWith(GO_KEYRING_HEX_PREFIX)) {
    return Buffer.from(text.slice(GO_KEYRING_HEX_PREFIX.length), "hex").toString("utf8");
  }
  return text;
}

export function readWindowsCliCredential(
  architecture: NodeJS.Architecture,
): Uint8Array | undefined {
  if (architecture !== "x64" && architecture !== "arm64") {
    throw new Error(`no credential access on ${architecture}`);
  }
  const { DataType, load, open } = requireExternal("ffi-rs") as typeof import("ffi-rs");
  open({ library: "t3-advapi32", path: "advapi32.dll" });
  open({ library: "t3-kernel32", path: "kernel32.dll" });
  const copy = (into: Buffer, from: bigint) =>
    load({
      library: "t3-kernel32",
      funcName: "RtlMoveMemory",
      retType: DataType.Void,
      paramsType: [DataType.U8Array, DataType.BigInt, DataType.BigInt],
      paramsValue: [into, from, BigInt(into.length)],
    });
  const credentialPtrBuffer = Buffer.alloc(WIN64_POINTER_BYTES);
  const read = load({
    library: "t3-advapi32",
    funcName: "CredReadW",
    retType: DataType.I32,
    paramsType: [DataType.WString, DataType.U32, DataType.U32, DataType.U8Array],
    paramsValue: [WINDOWS_GO_KEYRING_TARGET, WIN32_CRED_TYPE_GENERIC, 0, credentialPtrBuffer],
    errno: true as const,
  });
  if (read.value === 0) {
    if (read.errnoCode === WIN32_ERROR_NOT_FOUND) return undefined;
    throw new Error(`CredReadW failed with Windows error ${read.errnoCode}`);
  }
  const credential = credentialPtrBuffer.readBigUInt64LE();
  try {
    const header = Buffer.alloc(WIN64_CREDENTIALW_HEADER_BYTES);
    copy(header, credential);
    const size = header.readUInt32LE(WIN64_CREDENTIALW_BLOB_SIZE_OFFSET);
    if (size === 0) return undefined;
    const blob = Buffer.alloc(size);
    copy(blob, header.readBigUInt64LE(WIN64_CREDENTIALW_BLOB_PTR_OFFSET));
    return blob;
  } finally {
    load({
      library: "t3-advapi32",
      funcName: "CredFree",
      retType: DataType.Void,
      paramsType: [DataType.BigInt],
      paramsValue: [credential],
    });
  }
}

export const readAntigravityCliKeyringSecret = (
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): Effect.Effect<string | undefined, AntigravityKeyringError> =>
  Effect.tryPromise({
    try: async () => {
      const secret =
        platform === "win32"
          ? readWindowsCliCredential(architecture)
          : await new (
              requireExternal("@napi-rs/keyring") as typeof import("@napi-rs/keyring")
            ).AsyncEntry("gemini", "antigravity").getSecret();
      return secret ? decodeGoKeyringSecret(secret) : undefined;
    },
    catch: (cause) => new AntigravityKeyringError({ cause }),
  });
