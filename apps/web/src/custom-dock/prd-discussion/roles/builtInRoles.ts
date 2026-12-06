import type { MascotAvatarId } from "../avatars/MascotAvatar";

const BUILT_IN_ROLE_IDS = [
  "pm",
  "editor",
  "frontend",
  "backend",
  "reviewer",
  "ideator",
  "copywriter",
  "researcher",
  "auditor",
] as const;

export type BuiltInRoleId = (typeof BUILT_IN_ROLE_IDS)[number];

export interface BuiltInRoleDefinition {
  readonly id: BuiltInRoleId;
  readonly avatarId: MascotAvatarId;
  readonly color: string;
  readonly readOnly: boolean;
  readonly isModerator?: boolean;
}

export const BUILT_IN_ROLES: ReadonlyArray<BuiltInRoleDefinition> = [
  {
    id: "pm",
    avatarId: "plain-warm-gray",
    color: "#78716c",
    readOnly: false,
  },
  {
    id: "editor",
    avatarId: "glasses-purple",
    color: "#8b5cf6",
    readOnly: true,
    isModerator: true,
  },
  {
    id: "frontend",
    avatarId: "beret-pink",
    color: "#ec4899",
    readOnly: false,
  },
  {
    id: "backend",
    avatarId: "cap-cobalt",
    color: "#3b82f6",
    readOnly: false,
  },
  {
    id: "reviewer",
    avatarId: "magnifier-green",
    color: "#10b981",
    readOnly: true,
  },
  {
    id: "ideator",
    avatarId: "bulb-yellow",
    color: "#eab308",
    readOnly: true,
  },
  {
    id: "copywriter",
    avatarId: "bunny-lilac",
    color: "#a855f7",
    readOnly: false,
  },
  {
    id: "researcher",
    avatarId: "sprout-teal",
    color: "#06b6d4",
    readOnly: true,
  },
  {
    id: "auditor",
    avatarId: "bear-graphite",
    color: "#64748b",
    readOnly: true,
  },
];

export const DEFAULT_SEAT_ROLES: ReadonlyArray<BuiltInRoleId> = ["reviewer", "ideator", "auditor"];

const BUILT_IN_ROLE_MAP = new Map<string, BuiltInRoleDefinition>(
  BUILT_IN_ROLES.map((role) => [role.id, role]),
);

export function getBuiltInRole(roleId: string): BuiltInRoleDefinition | undefined {
  return BUILT_IN_ROLE_MAP.get(roleId);
}
