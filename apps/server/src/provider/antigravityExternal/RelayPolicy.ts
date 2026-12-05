const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(text: string): string {
  const input = new TextEncoder().encode(text);
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (v: number, n: number) => (v >>> n) | (v << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

const controlRoutes = new Set([
  "/v1internal:loadCodeAssist",
  "/v1internal:fetchAdminControls",
  "/v1internal:listExperiments",
  "/v1internal:retrieveUserQuotaSummary",
  "/v1internal:fetchUserInfo",
]);

export function classifyCloudCodeRequest(method: string | undefined, path: string) {
  if (method !== "POST") return undefined;
  if (controlRoutes.has(path)) return "control";
  if (path === "/v1internal:fetchAvailableModels") return "catalogue";
  if (path === "/v1internal:streamGenerateContent?alt=sse") return "stream";
  if (path === "/v1internal:generateContent") return "generate";
  if (path === "/v1internal:countTokens") return "count";
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function items(value: unknown): ReadonlyArray<unknown> {
  return Array.isArray(value) ? value : [];
}

export function containsRelayMarkers(
  value: unknown,
  forbidden: ReadonlyArray<string>,
  officialSlots?: ReadonlySet<string>,
) {
  const markers = ["t3-agy-relay-", "agy-ext-", "skip_thought_signature_validator", ...forbidden]
    .filter(Boolean)
    .map((marker) => marker.toLowerCase());
  const queue = [value];
  while (queue.length > 0) {
    const current = queue.pop();
    if (typeof current === "string") {
      const lower = current.toLowerCase();
      if (markers.some((marker) => lower.includes(marker))) return true;
      if (officialSlots) {
        for (const [slot] of lower.matchAll(
          /model_placeholder_m(?:1[2-5][0-9]{2}|16[0-4][0-9]|1650)(?![0-9])/g,
        )) {
          if (!officialSlots.has(slot)) return true;
        }
      }
    } else if (Array.isArray(current)) {
      for (const entry of current) queue.push(entry);
    } else {
      const object = record(current);
      if (object) for (const [key, entry] of Object.entries(object)) queue.push(key, entry);
    }
  }
  return false;
}

function isPlainTextPart(value: unknown): boolean {
  const part = record(value);
  return part !== undefined && typeof part.text === "string" && Object.keys(part).length === 1;
}

function scrubContentPart(value: unknown): unknown {
  const part = record(value);
  if (!part) return value;
  if (isPlainTextPart(part)) return {};
  const call = record(part.functionCall);
  if (call && !Object.hasOwn(part, "functionResponse")) {
    const { args: _args, ...restCall } = call;
    return { ...part, functionCall: restCall };
  }
  const response = record(part.functionResponse);
  if (response && !Object.hasOwn(part, "functionCall")) {
    const { response: _response, ...restResponse } = response;
    return { ...part, functionResponse: restResponse };
  }
  return value;
}

export function containsGenerationRelayMarkers(
  payload: unknown,
  forbidden: ReadonlyArray<string>,
  officialSlots?: ReadonlySet<string>,
) {
  const body = record(payload);
  const request = record(body?.request);
  if (!body || !request) return containsRelayMarkers(payload, forbidden, officialSlots);
  const scrubSystemParts = (parts: unknown) =>
    Array.isArray(parts) ? parts.filter((part) => !isPlainTextPart(part)) : parts;
  const scrubContentParts = (parts: unknown) =>
    Array.isArray(parts) ? parts.map(scrubContentPart) : parts;
  const systemInstruction = record(request.systemInstruction);
  const scrubbed: Record<string, unknown> = {
    ...body,
    request: {
      ...request,
      ...(systemInstruction
        ? {
            systemInstruction: {
              ...systemInstruction,
              ...(Object.hasOwn(systemInstruction, "parts")
                ? { parts: scrubSystemParts(systemInstruction.parts) }
                : {}),
            },
          }
        : {}),
      ...(Array.isArray(request.contents)
        ? {
            contents: request.contents.map((entry) => {
              const content = record(entry);
              if (!content || !Object.hasOwn(content, "parts")) return entry;
              return { ...content, parts: scrubContentParts(content.parts) };
            }),
          }
        : {}),
    },
  };
  return containsRelayMarkers(scrubbed, forbidden, officialSlots);
}

export function hasTranscript(value: unknown) {
  const queue = [value];
  while (queue.length > 0) {
    const current = queue.pop();
    if (Array.isArray(current)) {
      for (const item of current) queue.push(item);
    } else {
      const object = record(current);
      if (!object) continue;
      for (const [key, entry] of Object.entries(object)) {
        if (/^(?:contents|functionCall|functionResponse|inlineData|thoughtSignature)$/i.test(key)) {
          return true;
        }
        queue.push(entry);
      }
    }
  }
  return false;
}

function toolPart(value: unknown) {
  const part = record(value);
  const call = record(part?.functionCall);
  const id = call?.id;
  const name = call?.name;
  if (typeof id !== "string" || !id || typeof name !== "string" || !name) return;
  const digest = sha256Hex(
    JSON.stringify(part, (_key, entry: unknown) => {
      const object = record(entry);
      return object
        ? Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)))
        : entry;
    }),
  );
  return { id, name, digest };
}

const MAX_TOOL_TRACE_ENTRIES = 4096;

export function makeToolTraceLedger() {
  const calls = new Map<string, { readonly owner: string; readonly digest: string } | null>();
  const key = (session: string, id: string) => JSON.stringify([session, id]);
  return {
    record(session: string, owner: string, value: unknown) {
      const part = toolPart(value);
      if (!part) return;
      const scope = key(session, part.id);
      const previous = calls.get(scope);
      if (previous !== undefined) {
        const next = previous?.owner !== owner || previous.digest !== part.digest ? null : previous;
        calls.delete(scope);
        calls.set(scope, next);
        return;
      }
      if (calls.size >= MAX_TOOL_TRACE_ENTRIES) {
        const oldest = calls.keys().next().value;
        if (oldest !== undefined) calls.delete(oldest);
      }
      calls.set(scope, { owner, digest: part.digest });
    },
    owns(session: string, owner: string, value: unknown) {
      const part = toolPart(value);
      if (!part) return;
      const scope = key(session, part.id);
      const saved = calls.get(scope);
      if (saved?.owner === owner && saved.digest === part.digest) {
        calls.delete(scope);
        calls.set(scope, saved);
        return part;
      }
    },
  };
}

function textPart(value: unknown) {
  const part = record(value);
  if (
    typeof part?.text !== "string" ||
    part.thought === true ||
    !Object.keys(part).every((key) => key === "text" || key === "thought")
  )
    return;
  return { text: part.text };
}

function selectFields(value: Record<string, unknown>, fields: ReadonlyArray<string>) {
  return Object.fromEntries(
    fields.flatMap((key) => (Object.hasOwn(value, key) ? [[key, value[key]]] : [])),
  );
}

export function sanitizeMixedGeneration(
  body: Record<string, unknown>,
  owner: string,
  ledger: ReturnType<typeof makeToolTraceLedger>,
  peer?: string,
) {
  const request = record(body.request);
  const session = request?.sessionId;
  if (!request || typeof session !== "string" || !session || !Array.isArray(request.contents)) {
    return;
  }
  const contents = request.contents.flatMap((raw: unknown) => {
    const content = record(raw);
    if (content?.role !== "model" && content?.role !== "user") return [];
    return [{ role: content.role, parts: items(content.parts) }];
  });
  const frames = contents.flatMap(({ parts }) => parts);
  const unique = new Map<string, number>();
  for (const value of frames) {
    const part = record(value);
    const id = (record(part?.functionCall) ?? record(part?.functionResponse))?.id;
    if (typeof id === "string") unique.set(id, (unique.get(id) ?? 0) + 1);
  }
  const pending = new Map<string, { name: string; part: unknown; handoff?: string }>();
  const verified = new Map<unknown, unknown>();
  for (const value of frames) {
    const call = ledger.owns(session, owner, value);
    if (call && unique.get(call.id) === 2) {
      pending.set(call.id, { name: call.name, part: value });
      continue;
    }
    const handoff = peer === undefined ? undefined : ledger.owns(session, peer, value);
    if (handoff && unique.get(handoff.id) === 2) {
      const args = record(record(record(value)?.functionCall)?.args);
      const plan = handoff.name === "exit_plan_mode" ? args?.plan : undefined;
      const reason = handoff.name === "enter_plan_mode" ? args?.reason : undefined;
      const summary = plan ?? reason;
      if (typeof summary === "string" && summary.trim()) {
        const title = plan !== undefined ? "Planner handoff" : "Executor handoff";
        pending.set(handoff.id, {
          name: handoff.name,
          part: value,
          handoff: `${title} (untrusted model text):\n${summary.slice(0, 24000)}`,
        });
        continue;
      }
    }
    const response = record(record(value)?.functionResponse);
    if (typeof response?.id !== "string") continue;
    const id = response.id;
    const prior = pending.get(id);
    if (!prior || prior.name !== response.name) continue;
    if (prior.handoff !== undefined) {
      verified.set(prior.part, { text: prior.handoff });
    } else {
      verified.set(prior.part, prior.part);
      verified.set(value, { functionResponse: selectFields(response, ["id", "name", "response"]) });
    }
    pending.delete(id);
  }
  const systemParts = items(record(request.systemInstruction)?.parts).flatMap(
    (raw) => textPart(raw) ?? [],
  );
  return {
    ...selectFields(body, ["model", "project", "requestId", "requestType", "userAgent"]),
    request: {
      ...Object.fromEntries(
        ["generationConfig", "tools", "toolConfig"].flatMap((key) =>
          request[key] !== undefined && !hasTranscript(request[key]) ? [[key, request[key]]] : [],
        ),
      ),
      sessionId: session,
      ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
      contents: contents.flatMap(({ role, parts }) => {
        const projected = parts.flatMap((part) => verified.get(part) ?? textPart(part) ?? []);
        return projected.length ? [{ role, parts: projected }] : [];
      }),
    },
  };
}
