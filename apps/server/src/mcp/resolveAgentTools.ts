import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  type ResolvedMcpServer,
  type ThreadToolOverrides,
  mcpServerTransportSummary,
  type McpServerConfig,
  type McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { SafeDataSettings } from "@t3tools/contracts/safeData";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
  mcpServerStartsEagerly,
} from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

const SAFE_DATA_MCP_SERVER_NAME = "safe-data";
const DEFAULT_SAFE_DATA_BRIDGE_COMMAND = "safe-data-mcp-bridge";
const DAEMON_EXECUTABLE_PATTERN = /^(.*[\\/])?safe-data-daemon(\.exe|\.cmd|\.bat)?$/i;
const LAUNCHER_PREFIX_PATTERN = /^(?:uv|python(?:\d+(?:\.\d+)*)?|py|poetry|pipx)(?:\.exe)?\s/i;

function splitCommandTokens(raw: string): ReadonlyArray<string> {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function replaceDaemonTokenWithBridge(token: string): string | null {
  const match = DAEMON_EXECUTABLE_PATTERN.exec(token);
  if (match) {
    return `${match[1] ?? ""}${DEFAULT_SAFE_DATA_BRIDGE_COMMAND}${match[2] ?? ""}`;
  }
  if (token === "safe_data_daemon.daemon") {
    return "safe_data_daemon.bridge_mcp";
  }
  return null;
}

function deriveSafeDataBridgeCommand(daemonCommand: string): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  const trimmed = daemonCommand.trim();
  if (trimmed.length === 0) {
    return { command: DEFAULT_SAFE_DATA_BRIDGE_COMMAND, args: [] };
  }
  if (!trimmed.includes('"') && !trimmed.includes("'") && !LAUNCHER_PREFIX_PATTERN.test(trimmed)) {
    const directReplacement = replaceDaemonTokenWithBridge(trimmed);
    if (directReplacement !== null) {
      return { command: directReplacement, args: [] };
    }
  }
  const tokens = splitCommandTokens(trimmed);
  if (tokens.length === 0) {
    return { command: DEFAULT_SAFE_DATA_BRIDGE_COMMAND, args: [] };
  }
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const replaced = replaceDaemonTokenWithBridge(tokens[index]!);
    if (replaced !== null) {
      const updated = [...tokens];
      updated[index] = replaced;
      return { command: updated[0]!, args: updated.slice(1) };
    }
  }
  return { command: DEFAULT_SAFE_DATA_BRIDGE_COMMAND, args: [] };
}

function buildManagedSafeDataMcpServer(safeData: SafeDataSettings): McpServerConfig {
  const { command, args } = deriveSafeDataBridgeCommand(safeData.daemonCommand);
  const env: McpServerVariable[] = [{ name: "PYTHONUTF8", value: "1", sensitive: false }];
  const dataDir = safeData.daemonDataDir.trim();
  if (dataDir.length > 0) {
    env.push({ name: "SAFE_DATA_DAEMON_HOME", value: dataDir, sensitive: false });
  }
  return {
    enabled: true,
    transport: {
      type: "stdio",
      command,
      args,
      env,
    },
  };
}

function withManagedSafeDataMcpServer(
  settings: ServerSettings,
  projectSettings: ServerSettings,
): ServerSettings {
  if (!settings.safeData.enabled) {
    return projectSettings;
  }
  if (Object.hasOwn(projectSettings.mcpServers, SAFE_DATA_MCP_SERVER_NAME)) {
    return projectSettings;
  }
  return {
    ...projectSettings,
    mcpServers: {
      ...projectSettings.mcpServers,
      [SAFE_DATA_MCP_SERVER_NAME]: buildManagedSafeDataMcpServer(settings.safeData),
    },
  };
}

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
): McpProviderSessionTools {
  const project = withManagedSafeDataMcpServer(
    settings,
    resolveProjectSettings(settings, projectId).settings,
  );
  const effective = applyThreadToolOverrides(project, threadOverrides);
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, { transport }]) => ({
      name,
      transport,
      ...(transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) => !isT3McpServer(settings, name),
  );
  return agentTools(servers, effective.disabledSkills, agentServersOff);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0 && disabledAgentMcpServers.length === 0
      ? ""
      : JSON.stringify({ servers, disabledSkills, disabledAgentMcpServers });
  return {
    servers,
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = withManagedSafeDataMcpServer(
    input.settings,
    resolveProjectSettings(input.settings, input.projectId).settings,
  );
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
