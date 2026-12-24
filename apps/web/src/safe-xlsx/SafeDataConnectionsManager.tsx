import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SafeDataConnectionDialect,
  SafeDataConnectionSummary,
  SafeDataConnectionTestRequest,
  SafeDataConnectionTestResponse,
  SafeDataConnectionUpsertRequest,
} from "@t3tools/contracts/safeData";
import { mSource, msg, T, useGT, Var } from "gt-react";
import { PlusIcon, ShieldAlertIcon, ShieldCheckIcon, Trash2Icon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { isSafeDataApiError, safeDataApi } from "./api";

export interface SafeDataConnectionsManagerProps {
  readonly environmentId: EnvironmentId;
  readonly connections: ReadonlyArray<SafeDataConnectionSummary>;
  readonly loading: boolean;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onConnectionsMutated: () => void;
}

const DIALECTS = [
  "mysql",
  "postgresql",
  "sqlite",
] as const satisfies ReadonlyArray<SafeDataConnectionDialect>;

const DIALECT_LABEL = {
  mysql: "MySQL",
  postgresql: "PostgreSQL",
  sqlite: "SQLite",
} as const satisfies Record<SafeDataConnectionDialect, string>;

const DEFAULT_PORT = {
  mysql: "3306",
  postgresql: "5432",
  sqlite: "",
} as const satisfies Record<SafeDataConnectionDialect, string>;

const CONNECTION_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const TARGET_FIELDS = ["host", "port", "database", "user"] as const;

type ConnectionFormProblem = "alias" | "alias-taken" | "target" | "port" | "write-user";

interface ConnectionFormValues {
  readonly name: string;
  readonly dialect: SafeDataConnectionDialect;
  readonly host: string;
  readonly port: string;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly sqlitePath: string;
  readonly writeEnabled: boolean;
  readonly writeUser: string;
  readonly writePassword: string;
  readonly clearWriteCredential: boolean;
}

type TestOutcome =
  | { readonly _tag: "response"; readonly response: SafeDataConnectionTestResponse }
  | { readonly _tag: "error"; readonly message: string };

const EMPTY_FORM: ConnectionFormValues = {
  name: "",
  dialect: "mysql",
  host: "",
  port: DEFAULT_PORT.mysql,
  database: "",
  user: "",
  password: "",
  sqlitePath: "",
  writeEnabled: false,
  writeUser: "",
  writePassword: "",
  clearWriteCredential: false,
};

const failureMessage = (error: unknown): string =>
  isSafeDataApiError(error) || error instanceof Error
    ? error.message
    : mSource(msg("Safe Data request failed."));

const isDefaultPort = (port: string): boolean =>
  (Object.values(DEFAULT_PORT) as ReadonlyArray<string>).includes(port.trim());

export function toSafeDataConnectionDialect(dialect: string): SafeDataConnectionDialect | null {
  if (dialect === "mysql") return "mysql";
  if (dialect === "postgresql" || dialect === "postgres" || dialect === "pg") return "postgresql";
  if (dialect === "sqlite") return "sqlite";
  return null;
}

export function describeSafeDataConnectionTarget(
  connection: SafeDataConnectionSummary,
): string | null {
  if (connection.sqlitePath) return connection.sqlitePath;
  if (!connection.host) return null;
  const port = connection.port ? `:${connection.port}` : "";
  const database = connection.database ? `/${connection.database}` : "";
  return `${connection.user ? `${connection.user}@` : ""}${connection.host}${port}${database}`;
}

function formValuesFromConnection(connection: SafeDataConnectionSummary): ConnectionFormValues {
  const dialect = toSafeDataConnectionDialect(connection.dialect) ?? "mysql";
  return {
    name: connection.name,
    dialect,
    host: connection.host ?? "",
    port:
      connection.port === undefined || connection.port === null
        ? DEFAULT_PORT[dialect]
        : String(connection.port),
    database: connection.database ?? "",
    user: connection.user ?? "",
    password: "",
    sqlitePath: connection.sqlitePath ?? "",
    writeEnabled: dialect !== "sqlite" && connection.hasWriteCredential,
    writeUser: connection.writeUser ?? "",
    writePassword: "",
    clearWriteCredential: false,
  };
}

const parsePort = (port: string): number | null => {
  if (!/^\d{1,5}$/.test(port.trim())) return null;
  const parsed = Number.parseInt(port, 10);
  return parsed >= 1 && parsed <= 65535 ? parsed : null;
};

function findTargetProblem(values: ConnectionFormValues): ConnectionFormProblem | null {
  if (values.dialect === "sqlite") {
    return values.sqlitePath.trim() === "" ? "target" : null;
  }
  if (values.host.trim() === "" || values.database.trim() === "" || values.user.trim() === "") {
    return "target";
  }
  return parsePort(values.port) === null ? "port" : null;
}

export function findConnectionFormProblem(
  values: ConnectionFormValues,
  takenAliases: ReadonlyArray<string>,
): ConnectionFormProblem | null {
  const name = values.name.trim();
  if (!CONNECTION_ALIAS_PATTERN.test(name)) return "alias";
  if (takenAliases.includes(name)) return "alias-taken";
  const targetProblem = findTargetProblem(values);
  if (targetProblem !== null) return targetProblem;
  return values.dialect !== "sqlite" && values.writeEnabled && values.writeUser.trim() === ""
    ? "write-user"
    : null;
}

function targetFields(values: ConnectionFormValues) {
  const database = values.database.trim();
  if (values.dialect === "sqlite") {
    return { sqlitePath: values.sqlitePath.trim() };
  }
  const port = parsePort(values.port);
  return {
    host: values.host.trim(),
    ...(port === null ? {} : { port }),
    ...(database === "" ? {} : { database }),
    user: values.user.trim(),
  };
}

const secretFields = (values: ConnectionFormValues) =>
  values.dialect === "sqlite" || values.password === "" ? {} : { password: values.password };

export function toSafeDataConnectionTestRequest(
  values: ConnectionFormValues,
  previousName: string | null,
): SafeDataConnectionTestRequest {
  return {
    ...(previousName === null ? {} : { existingName: previousName }),
    dialect: values.dialect,
    ...targetFields(values),
    ...secretFields(values),
  };
}

const targetChangedSince = (initial: ConnectionFormValues, values: ConnectionFormValues) =>
  values.dialect !== initial.dialect ||
  TARGET_FIELDS.some((field) => values[field].trim() !== initial[field].trim());

export function toSafeDataConnectionUpsertRequest(
  values: ConnectionFormValues,
  initial: ConnectionFormValues,
  previousName: string | null,
): SafeDataConnectionUpsertRequest | null {
  if (findTargetProblem(values) !== null) return null;
  const request: SafeDataConnectionUpsertRequest = {
    name: values.name.trim(),
    ...(previousName === null ? {} : { previousName }),
    dialect: values.dialect,
    ...targetFields(values),
    ...secretFields(values),
  };
  if (values.dialect === "sqlite") return request;
  if (values.clearWriteCredential) return { ...request, clearWriteCredential: true };
  const writeUser = values.writeUser.trim();
  if (!values.writeEnabled || writeUser === "") return request;
  const keepsStoredWriteCredential =
    previousName !== null && writeUser === initial.writeUser.trim() && values.writePassword === "";
  if (keepsStoredWriteCredential) return request;
  return {
    ...request,
    writeUser,
    ...(values.writePassword === "" ? {} : { writePassword: values.writePassword }),
  };
}

function SecurityBoundaryNotice() {
  return (
    <div
      data-safe-connections-boundary
      className="space-y-1.5 rounded-lg border border-info/30 bg-info/8 p-2.5 text-xs leading-relaxed"
    >
      <p className="flex items-center gap-1.5 font-medium text-foreground">
        <ShieldCheckIcon className="size-3.5 text-info-foreground" aria-hidden="true" />
        <T>Security boundary</T>
      </p>
      <ul className="list-disc space-y-0.5 ps-4 text-muted-foreground">
        <li>
          <T>
            Only a session with the settings:write scope can add, test, or delete connections, and
            only from this panel.
          </T>
        </li>
        <li>
          <T>Passwords are write-only. They are stored and never shown here again.</T>
        </li>
        <li>
          <T>
            Saved to connections.local.yaml with 0600 permissions on the host. The file never
            reaches an agent.
          </T>
        </li>
        <li>
          <T>
            Saving takes effect at once, with no daemon restart. Agents see only the alias and
            dialect, over read-only transactions.
          </T>
        </li>
      </ul>
    </div>
  );
}

function TestOutcomeView({ outcome }: { readonly outcome: TestOutcome }) {
  const gt = useGT();
  if (outcome._tag === "error" || !outcome.response.ok) {
    const reason =
      outcome._tag === "error"
        ? outcome.message
        : (outcome.response.message ??
          outcome.response.code ??
          mSource(msg("The daemon rejected the connection.")));
    return (
      <p
        data-safe-connection-test-result="failed"
        className="break-words text-2xs text-destructive-foreground"
      >
        {gt`Connection failed: ${{ message: reason }}`}
      </p>
    );
  }
  const response = outcome.response;
  const verified = response.readOnlyVerified === true;
  const measured =
    response.tableCount !== undefined && response.durationMs !== undefined ? response : null;
  return (
    <p
      data-safe-connection-test-result="passed"
      className={cn("text-2xs", verified ? "text-success-foreground" : "text-warning-foreground")}
    >
      {measured ? (
        verified ? (
          <T>
            Connected (read-only transaction) · <Var>{measured.tableCount}</Var> tables ·{" "}
            <Var>{measured.durationMs}</Var> ms
          </T>
        ) : (
          <T>
            Read-only mode could not be verified · <Var>{measured.tableCount}</Var> tables ·{" "}
            <Var>{measured.durationMs}</Var> ms
          </T>
        )
      ) : verified ? (
        <T>Connected (read-only transaction)</T>
      ) : (
        <T>Read-only mode could not be verified</T>
      )}
    </p>
  );
}

function ConnectionRow({
  connection,
  readOnly,
  busy,
  testing,
  confirmingDelete,
  deleting,
  outcome,
  onTest,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: {
  readonly connection: SafeDataConnectionSummary;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly testing: boolean;
  readonly confirmingDelete: boolean;
  readonly deleting: boolean;
  readonly outcome: TestOutcome | undefined;
  readonly onTest: () => void;
  readonly onEdit: () => void;
  readonly onRequestDelete: () => void;
  readonly onConfirmDelete: () => void;
  readonly onCancelDelete: () => void;
}) {
  const gt = useGT();
  const target = describeSafeDataConnectionTarget(connection);
  const dialect = toSafeDataConnectionDialect(connection.dialect);
  const locked = readOnly || busy;
  return (
    <li
      data-safe-connection-row={connection.name}
      className="space-y-1.5 rounded-lg border border-border bg-background p-2.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="min-w-0 break-all font-mono text-xs font-semibold text-foreground">
          {connection.name}
        </span>
        <Badge variant="outline">{connection.dialect}</Badge>
        {connection.hasWriteCredential ? (
          <Badge variant="warning">
            {connection.writeUser ? (
              <T>
                Write credential · <Var>{connection.writeUser}</Var>
              </T>
            ) : (
              <T>Write credential</T>
            )}
          </Badge>
        ) : (
          <Badge variant="success">
            <T>Read-only</T>
          </Badge>
        )}
        <span className="ms-auto flex items-center gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={locked || confirmingDelete}
            onClick={onTest}
            data-safe-connection-test
          >
            {testing ? <Spinner /> : null}
            <T>Test</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={locked || confirmingDelete || dialect === null}
            onClick={onEdit}
            data-safe-connection-edit
          >
            <T>Edit</T>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost-destructive"
            disabled={locked || confirmingDelete}
            aria-label={gt`Delete connection ${{ name: connection.name }}`}
            onClick={onRequestDelete}
            data-safe-connection-delete
          >
            <Trash2Icon aria-hidden="true" />
          </Button>
        </span>
      </div>
      {target !== null && (
        <p className="break-all font-mono text-2xs text-muted-foreground">{target}</p>
      )}
      {confirmingDelete && (
        <div
          role="alert"
          data-safe-connection-delete-confirm
          className="flex flex-wrap items-center gap-2 rounded-md border border-warning/30 bg-warning/16 px-2.5 py-2 text-xs leading-relaxed text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            <T>Deleting this connection removes its stored passwords for good.</T>
          </span>
          <span className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="destructive"
              disabled={locked}
              aria-label={gt`Confirm delete connection ${{ name: connection.name }}`}
              onClick={onConfirmDelete}
              data-safe-connection-delete-confirm-button
            >
              {deleting ? <Spinner /> : null}
              <T>Confirm delete</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              autoFocus
              disabled={locked}
              onClick={onCancelDelete}
              data-safe-connection-delete-cancel
            >
              <T>Cancel</T>
            </Button>
          </span>
        </div>
      )}
      {outcome !== undefined && <TestOutcomeView outcome={outcome} />}
    </li>
  );
}

function ConnectionForm({
  environmentId,
  initial,
  previousName,
  takenAliases,
  onDone,
  onSaved,
  onConnectionsMutated,
}: {
  readonly environmentId: EnvironmentId;
  readonly initial: ConnectionFormValues;
  readonly previousName: string | null;
  readonly takenAliases: ReadonlyArray<string>;
  readonly onDone: () => void;
  readonly onSaved: (name: string) => void;
  readonly onConnectionsMutated: () => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const hostId = useId();
  const portId = useId();
  const databaseId = useId();
  const userId = useId();
  const passwordId = useId();
  const sqlitePathId = useId();
  const writeUserId = useId();
  const writePasswordId = useId();
  const [values, setValues] = useState<ConnectionFormValues>(initial);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [outcome, setOutcome] = useState<TestOutcome | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const requestEpoch = useRef(0);

  const editing = previousName !== null;
  const isSqlite = values.dialect === "sqlite";
  const idle = busy === null;
  const targetProblem = findTargetProblem(values);
  const problem = findConnectionFormProblem(values, takenAliases);
  const storedPasswordApplies = editing && initial.dialect !== "sqlite";
  const patch = (changes: Partial<ConnectionFormValues>) =>
    setValues((current) => ({ ...current, ...changes }));

  const chooseDialect = (dialect: SafeDataConnectionDialect) => {
    requestEpoch.current += 1;
    setBusy(null);
    setValues((current) => ({
      ...current,
      dialect,
      password: "",
      writePassword: "",
      ...(isDefaultPort(current.port) ? { port: DEFAULT_PORT[dialect] } : {}),
    }));
    setOutcome(null);
    setSaveError(null);
  };

  const runTest = async () => {
    if (!idle || targetProblem !== null) return;
    const epoch = ++requestEpoch.current;
    setBusy("test");
    setOutcome(null);
    let next: TestOutcome;
    try {
      next = {
        _tag: "response",
        response: await safeDataApi.testConnection(
          environmentId,
          toSafeDataConnectionTestRequest(values, previousName),
        ),
      };
    } catch (error) {
      next = { _tag: "error", message: failureMessage(error) };
    }
    if (epoch !== requestEpoch.current) return;
    setOutcome(next);
    setBusy(null);
  };

  const runSave = async () => {
    if (!idle) return;
    const request = toSafeDataConnectionUpsertRequest(values, initial, previousName);
    if (request === null || problem !== null) return;
    const epoch = ++requestEpoch.current;
    setBusy("save");
    setSaveError(null);
    let failure: string | null = null;
    try {
      await safeDataApi.upsertConnection(environmentId, request);
    } catch (error) {
      failure = failureMessage(error);
    }
    if (epoch !== requestEpoch.current) return;
    setBusy(null);
    if (failure !== null) {
      setSaveError(failure);
      return;
    }
    toastManager.add({ type: "success", title: gt`Connection saved and live` });
    onConnectionsMutated();
    onSaved(request.name);
  };

  let problemMessage: string | null = null;
  switch (problem) {
    case "alias":
      problemMessage = gt`Use up to 64 letters, digits, "-", "_" or ".", and start with a letter or digit.`;
      break;
    case "alias-taken":
      problemMessage = gt`Another connection already uses this alias.`;
      break;
    case "target":
      problemMessage = isSqlite
        ? gt`Enter the path of the SQLite file.`
        : gt`Enter the host, database, and read-only user.`;
      break;
    case "port":
      problemMessage = gt`Enter a port from 1 to 65535.`;
      break;
    case "write-user":
      problemMessage = gt`Enter the write account, or turn off the separate write credential.`;
      break;
  }

  const fieldClass = "space-y-1";
  const labelClass = "block text-2xs font-medium text-muted-foreground";
  const hintClass = "text-2xs text-muted-foreground";

  return (
    <form
      data-safe-connection-form
      data-safe-connection-form-mode={editing ? "edit" : "create"}
      className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void runSave();
      }}
    >
      <h4 className="text-sm font-medium">
        {editing ? gt`Edit connection ${{ name: previousName }}` : gt`Add read-only connection`}
      </h4>

      <div className={fieldClass}>
        <label className={labelClass} htmlFor={nameId}>
          <T>Connection alias</T>
        </label>
        <Input
          id={nameId}
          nativeInput
          value={values.name}
          autoComplete="off"
          onChange={(event) => patch({ name: event.currentTarget.value })}
        />
      </div>

      <div className={fieldClass}>
        <span className={labelClass}>
          <T>Dialect</T>
        </span>
        <ToggleGroup
          variant="segmented"
          aria-label={gt`Dialect`}
          value={[values.dialect]}
          disabled={!idle}
          onValueChange={(next) => {
            const selected = DIALECTS.find((option) => option === next[0]);
            if (selected) chooseDialect(selected);
          }}
        >
          {DIALECTS.map((option) => (
            <ToggleGroupItem key={option} value={option} data-safe-connection-dialect={option}>
              {DIALECT_LABEL[option]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      {isSqlite ? (
        <div className={fieldClass}>
          <label className={labelClass} htmlFor={sqlitePathId}>
            <T>SQLite file path</T>
          </label>
          <Input
            id={sqlitePathId}
            nativeInput
            font="mono"
            value={values.sqlitePath}
            onChange={(event) => patch({ sqlitePath: event.currentTarget.value })}
          />
        </div>
      ) : (
        <>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <div className={fieldClass}>
              <label className={labelClass} htmlFor={hostId}>
                <T>Host</T>
              </label>
              <Input
                id={hostId}
                nativeInput
                value={values.host}
                autoComplete="off"
                placeholder="127.0.0.1"
                onChange={(event) => patch({ host: event.currentTarget.value })}
              />
            </div>
            <div className={fieldClass}>
              <label className={labelClass} htmlFor={portId}>
                <T>Port</T>
              </label>
              <Input
                id={portId}
                nativeInput
                inputMode="numeric"
                value={values.port}
                onChange={(event) => patch({ port: event.currentTarget.value })}
              />
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className={fieldClass}>
              <label className={labelClass} htmlFor={databaseId}>
                <T>Database</T>
              </label>
              <Input
                id={databaseId}
                nativeInput
                value={values.database}
                autoComplete="off"
                onChange={(event) => patch({ database: event.currentTarget.value })}
              />
            </div>
            <div className={fieldClass}>
              <label className={labelClass} htmlFor={userId}>
                <T>Read-only user</T>
              </label>
              <Input
                id={userId}
                nativeInput
                value={values.user}
                autoComplete="off"
                onChange={(event) => patch({ user: event.currentTarget.value })}
              />
            </div>
          </div>
          <div className={fieldClass}>
            <label className={labelClass} htmlFor={passwordId}>
              <T>Password</T>
            </label>
            <Input
              id={passwordId}
              nativeInput
              type="password"
              autoComplete="new-password"
              value={values.password}
              onChange={(event) => patch({ password: event.currentTarget.value })}
            />
            <p className={hintClass}>
              {!storedPasswordApplies ? (
                <T>Optional. Write-only, and never shown again after saving.</T>
              ) : targetChangedSince(initial, values) ? (
                <T>The target or dialect changed. Enter the password again.</T>
              ) : (
                <T>Leave blank to keep the stored password.</T>
              )}
            </p>
          </div>
        </>
      )}

      {!isSqlite && (
        <details data-safe-connection-advanced className="text-xs">
          <summary className="cursor-pointer text-2xs font-medium text-muted-foreground">
            <T>Advanced: separate write credential</T>
          </summary>
          <div className="mt-2 space-y-2">
            <label className="flex cursor-pointer items-start gap-2">
              <Checkbox
                checked={values.writeEnabled}
                disabled={!idle}
                onCheckedChange={(checked) =>
                  patch({
                    writeEnabled: checked,
                    ...(checked ? { clearWriteCredential: false } : {}),
                  })
                }
              />
              <span className="min-w-0">
                <span className="block font-medium text-foreground">
                  <T>Use a separate account for staged writes</T>
                </span>
                <span className="block text-2xs text-muted-foreground">
                  {editing && initial.writeEnabled ? (
                    <T>
                      Staging commits use it. Turning this off on its own keeps the stored write
                      credential. To revoke it, tick “Remove the stored write credential” below.
                    </T>
                  ) : (
                    <T>Staging commits use it. Leave it off for a purely read-only connection.</T>
                  )}
                </span>
              </span>
            </label>
            {values.writeEnabled && (
              <div className="grid gap-2 sm:grid-cols-2">
                <div className={fieldClass}>
                  <label className={labelClass} htmlFor={writeUserId}>
                    <T>Write user</T>
                  </label>
                  <Input
                    id={writeUserId}
                    nativeInput
                    value={values.writeUser}
                    autoComplete="off"
                    onChange={(event) => patch({ writeUser: event.currentTarget.value })}
                  />
                </div>
                <div className={fieldClass}>
                  <label className={labelClass} htmlFor={writePasswordId}>
                    <T>Write password</T>
                  </label>
                  <Input
                    id={writePasswordId}
                    nativeInput
                    type="password"
                    autoComplete="new-password"
                    value={values.writePassword}
                    onChange={(event) => patch({ writePassword: event.currentTarget.value })}
                  />
                </div>
              </div>
            )}
            {editing && initial.writeEnabled && (
              <label className="flex cursor-pointer items-start gap-2">
                <Checkbox
                  checked={values.clearWriteCredential}
                  disabled={!idle}
                  onCheckedChange={(checked) =>
                    patch({
                      clearWriteCredential: checked,
                      writeEnabled: checked ? false : initial.writeEnabled,
                    })
                  }
                />
                <span className="min-w-0 font-medium text-foreground">
                  <T>Remove the stored write credential</T>
                </span>
              </label>
            )}
          </div>
        </details>
      )}

      {outcome !== null && <TestOutcomeView outcome={outcome} />}
      {saveError !== null && (
        <p role="alert" className="break-words text-xs text-destructive-foreground">
          {gt`Could not save the connection: ${{ message: saveError }}`}
        </p>
      )}
      {problemMessage !== null && idle && <p className={hintClass}>{problemMessage}</p>}

      <div className="flex flex-wrap justify-end gap-2">
        {editing && (
          <Button type="button" size="sm" variant="ghost" disabled={!idle} onClick={onDone}>
            <T>Cancel editing</T>
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!idle || targetProblem !== null}
          onClick={() => void runTest()}
          data-safe-connection-form-test
        >
          {busy === "test" ? <Spinner /> : null}
          <T>Test read-only connection</T>
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={!idle || problem !== null}
          data-safe-connection-form-save
        >
          {busy === "save" ? <Spinner /> : null}
          <T>Save and apply now</T>
        </Button>
      </div>
    </form>
  );
}

export function SafeDataConnectionsManager({
  environmentId,
  connections,
  loading,
  error,
  readOnly,
  onConnectionsMutated,
}: SafeDataConnectionsManagerProps) {
  const gt = useGT();
  const [editor, setEditor] = useState<{
    readonly key: number;
    readonly previousName: string | null;
    readonly initial: ConnectionFormValues;
  } | null>(null);
  const [testingName, setTestingName] = useState<string | null>(null);
  const [testOutcomes, setTestOutcomes] = useState<ReadonlyMap<string, TestOutcome>>(
    () => new Map(),
  );
  const [confirmingDeleteName, setConfirmingDeleteName] = useState<string | null>(null);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const forgetConnections = (names: ReadonlyArray<string | null>) => {
    setTestOutcomes((current) => {
      const kept = [...current].filter(([name]) => !names.includes(name));
      return kept.length === current.size ? current : new Map(kept);
    });
    setDeleteError(null);
  };

  const openEditor = (connection?: SafeDataConnectionSummary) => {
    setEditor({
      key: (editor?.key ?? 0) + 1,
      previousName: connection?.name ?? null,
      initial: connection === undefined ? EMPTY_FORM : formValuesFromConnection(connection),
    });
  };

  const runTest = async (name: string) => {
    setTestingName(name);
    let outcome: TestOutcome;
    try {
      outcome = {
        _tag: "response",
        response: await safeDataApi.testConnection(environmentId, { existingName: name }),
      };
    } catch (error) {
      outcome = { _tag: "error", message: failureMessage(error) };
    }
    setTestOutcomes((current) => new Map(current).set(name, outcome));
    setTestingName((current) => (current === name ? null : current));
  };

  const runDelete = async (name: string) => {
    setDeletingName(name);
    setDeleteError(null);
    try {
      await safeDataApi.deleteConnection(environmentId, name);
      toastManager.add({ type: "success", title: gt`Connection ${{ name }} deleted` });
      forgetConnections([name]);
      setEditor((current) => (current?.previousName === name ? null : current));
      onConnectionsMutated();
    } catch (error) {
      setDeleteError(failureMessage(error));
    } finally {
      setDeletingName(null);
      setConfirmingDeleteName(null);
    }
  };

  const rowBusy = deletingName !== null || testingName !== null;
  const showEmpty = !loading && error === null && connections.length === 0;

  return (
    <div data-safe-connections-manager className="space-y-3">
      <SecurityBoundaryNotice />
      <section aria-label={gt`Configured connections`} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-1.5 text-sm font-medium">
            <T>Configured connections</T>
            {loading && connections.length > 0 && <Spinner size="xs" tone="muted" />}
          </h4>
          {!readOnly && editor === null && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => openEditor()}
              data-safe-connection-add
            >
              <PlusIcon aria-hidden="true" />
              <T>Add read-only connection</T>
            </Button>
          )}
        </div>

        {loading && connections.length === 0 && (
          <p className="text-xs text-muted-foreground">
            <T>Reading connections…</T>
          </p>
        )}
        {error !== null && (
          <p role="alert" className="break-words text-xs text-destructive-foreground">
            {gt`Could not read connections: ${{ message: error }}`}
          </p>
        )}
        {showEmpty && (
          <div
            role="alert"
            data-safe-connections-empty
            className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/16 p-2.5 text-xs leading-relaxed text-warning-foreground"
          >
            <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>
              <T>
                No read-only database connections yet. db_schema and db_query_masked fail closed
                until one is added.
              </T>
            </span>
          </div>
        )}

        {connections.length > 0 && (
          <ul className="space-y-1.5">
            {connections.map((connection) => (
              <ConnectionRow
                key={connection.name}
                connection={connection}
                readOnly={readOnly}
                busy={rowBusy}
                testing={testingName === connection.name}
                confirmingDelete={confirmingDeleteName === connection.name}
                deleting={deletingName === connection.name}
                outcome={testOutcomes.get(connection.name)}
                onTest={() => void runTest(connection.name)}
                onEdit={() => openEditor(connection)}
                onRequestDelete={() => setConfirmingDeleteName(connection.name)}
                onConfirmDelete={() => void runDelete(connection.name)}
                onCancelDelete={() => setConfirmingDeleteName(null)}
              />
            ))}
          </ul>
        )}

        {deleteError !== null && (
          <p role="alert" className="break-words text-xs text-destructive-foreground">
            {gt`Could not delete the connection: ${{ message: deleteError }}`}
          </p>
        )}

        {editor !== null && !readOnly && (
          <ConnectionForm
            key={editor.key}
            environmentId={environmentId}
            initial={editor.initial}
            previousName={editor.previousName}
            takenAliases={connections
              .filter((connection) => connection.name !== editor.previousName)
              .map((connection) => connection.name)}
            onConnectionsMutated={onConnectionsMutated}
            onDone={() => setEditor(null)}
            onSaved={(name) => {
              forgetConnections([editor.previousName, name]);
              setEditor(null);
            }}
          />
        )}
      </section>
    </div>
  );
}
