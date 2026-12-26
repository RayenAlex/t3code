import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectMemoryMode } from "@t3tools/contracts/projectMemory";

import { ProjectMemoryDockCapsule } from "~/components/chat/ProjectMemoryDockCapsule";

export interface ChatViewProjectMemoryCapsuleProps {
  readonly visible: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly mode: ProjectMemoryMode;
}

export function ChatViewProjectMemoryCapsule(props: ChatViewProjectMemoryCapsuleProps) {
  if (!props.visible || props.projectId === null) return null;
  return (
    <ProjectMemoryDockCapsule
      key={`${props.environmentId}:${props.threadId}`}
      enabled
      environmentId={props.environmentId}
      projectId={props.projectId}
      threadId={props.threadId}
      mode={props.mode}
    />
  );
}
