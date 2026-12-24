import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

function parseCredentialAttrs(stdinText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const line of stdinText.split(/\r?\n/)) {
    if (line === "") break;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    attrs[line.slice(0, eqIndex)] = line.slice(eqIndex + 1);
  }
  return attrs;
}

export async function runGitCredentialHelper(operationArg: string | undefined): Promise<number> {
  if (operationArg !== "get") {
    return 0;
  }

  const ipcUrl = process.env.T3_GIT_CRED_IPC_URL;
  const ipcToken = process.env.T3_GIT_CRED_IPC_TOKEN;
  if (!ipcUrl || !ipcToken) {
    return 1;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const attrs = parseCredentialAttrs(Buffer.concat(chunks).toString("utf8"));

  const response = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const req = HttpClientRequest.post(ipcUrl).pipe(
        HttpClientRequest.setBody(HttpBody.jsonUnsafe({ token: ipcToken, attrs })),
      );
      const res = yield* client.execute(req);
      const body = yield* res.text;
      return { statusCode: res.status, body };
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.result,
    ),
  );

  if (response._tag === "Failure" || response.success.statusCode !== 200) {
    return 1;
  }

  const parsed = JSON.parse(response.success.body) as {
    ok?: boolean;
    username?: string;
    password?: string;
  };
  if (!parsed.ok || typeof parsed.username !== "string" || typeof parsed.password !== "string") {
    return 1;
  }
  if (/[\r\n\0]/.test(parsed.username) || /[\r\n\0]/.test(parsed.password)) {
    return 1;
  }
  process.stdout.write(`username=${parsed.username}\npassword=${parsed.password}\n\n`);
  return 0;
}
