// @effect-diagnostics nodeBuiltinImport:off -- Hash only in-memory tool provenance, never retain raw traces.
import * as NodeCrypto from "node:crypto";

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

// Exclude plain prose and verified same-upstream tool data payloads (`args`/`response`) so normal
// code discussions or MCP tool outputs mentioning relay terms pass while protocol fields stay blocked.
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
  // Includes the signature and any extension fields; a modified part no longer proves origin.
  const digest = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify(part, (_key, entry: unknown) => {
        const object = record(entry);
        return object
          ? Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)))
          : entry;
      }),
    )
    .digest("hex");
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
