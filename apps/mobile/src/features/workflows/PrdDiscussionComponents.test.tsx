import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion, WorkflowRun, WorkflowRunDetail } from "@t3tools/contracts/workflow";
import type * as Atom from "effect/reactivity/Atom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Slot, mockState } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mockState: {
    goBack: vi.fn(),
    dispatch: vi.fn(),
    answerCommand: vi.fn(),
    signalCommandRun: vi.fn(),
    signalPresent: false,
    liveData: null as unknown,
    detailData: null as unknown,
    serverEnv: {} as Record<string, unknown>,
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: unknown) => ({ type: "PUSH", name, params }) },
  useNavigation: () => ({
    canGoBack: () => true,
    goBack: mockState.goBack,
    dispatch: mockState.dispatch,
  }),
}));

vi.mock("expo-crypto", () => ({
  randomUUID: () => "uuid-interject-test-1",
}));

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  const { AtomRegistry } = await import("effect/reactivity");
  const testRegistry = AtomRegistry.make();
  return {
    RegistryContext: React.createContext(testRegistry),
    useAtomValue: (atom: unknown) => {
      if (typeof atom === "object" && atom !== null && "label" in atom) {
        const label = String((atom as { label?: string }).label);
        if (label.includes("signal-disabled")) return false;
        if (label.includes("signal-perm")) return true;
      }
      return true;
    },
    useAtom: (atom: Atom.Writable<unknown, unknown>) => {
      const [val, setVal] = React.useState(() => atom);
      void val;
      return [
        mockState.serverEnv.__filterState ?? {
          issueFilter: "all",
          selectedIssueId: null,
          onlyChangedMind: false,
        },
        (next: unknown) => {
          const prev = mockState.serverEnv.__filterState ?? {
            issueFilter: "all",
            selectedIssueId: null,
            onlyChangedMind: false,
          };
          mockState.serverEnv.__filterState = typeof next === "function" ? next(prev) : next;
          setVal(atom);
        },
      ];
    },
  };
});

vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    placeholder,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (text: string) => void;
    placeholder?: string;
    accessibilityLabel?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChangeText(e.target.value)}
    />
  ),
}));

vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ title, subtitle }: { title: string; subtitle?: string }) => (
    <header>
      <span>{title}</span>
      {subtitle ? <span>{subtitle}</span> : null}
    </header>
  ),
}));

vi.mock("../../components/ui/SheetHeader", () => ({
  SheetHeader: ({ title }: { title: string }) => <header>{title}</header>,
}));

vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/GlassSurface", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: ({ title, detail }: { title: string; detail?: string }) => (
    <div>
      <span>{title}</span>
      <span>{detail}</span>
    </div>
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Chip", () => ({
  Chip: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (target: { tag?: string }) => {
    if (target?.tag === "live") {
      return { data: mockState.liveData, error: null };
    }
    return { data: mockState.detailData, error: null };
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mockState.answerCommand,
}));
vi.mock("./WorkflowStepCard", () => ({
  reportFailure: vi.fn(),
  useWorkflowThreadOpener: () => () => () => {},
}));
vi.mock("./WorkflowsScreen", () => ({
  WORKFLOW_TONE_CLASS: {
    input: "text-warning-foreground",
    failed: "text-danger-foreground",
    working: "text-primary",
    quiet: "text-foreground-muted",
    done: "text-foreground-muted",
  },
}));
vi.mock("../../state/server", () => {
  const base = {
    workflowsLive: () => ({ tag: "live" }),
    workflowRun: () => ({ tag: "detail" }),
    answerWorkflowQuestion: {
      permissionAtom: () => ({ label: "answer-perm" }),
    },
  };
  return {
    serverEnvironment: new Proxy(base, {
      get(target, prop) {
        if (prop === "signalWorkflowRun" && mockState.signalPresent) {
          return {
            label: "workflows.signal",
            permissionAtom: () => ({ label: "signal-perm" }),
            run: mockState.signalCommandRun,
          };
        }
        return (target as Record<string | symbol, unknown>)[prop];
      },
    }),
  };
});

import { chunkJsonForView, PRD_VERDICT_V1_PREFIX } from "./prdDiscussion";
import { PrdDiscussionIssuesSheet } from "./PrdDiscussionIssuesSheet";
import { PrdDiscussionRoomRouteScreen } from "./PrdDiscussionRoomRouteScreen";
import { PrdDiscussionVerdictSheet } from "./PrdDiscussionVerdictSheet";

const ENV_ID = EnvironmentId.make("env-test");

function buildFixtures() {
  const longArgument = "CHUNKED_BODY_TOKEN ".repeat(480) + "FINAL_TAIL_MARKER";
  const run: WorkflowRun = {
    runId: "run-ui-1",
    workflow: "prd-discussion",
    version: 2,
    title: "Mobile PRD Room",
    status: "waiting",
    detail: "Waiting at gate/1",
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:05:00.000Z",
    endedAt: null,
  };
  const question: WorkflowQuestion = {
    runId: "run-ui-1",
    name: "gate/1",
    askedAt: "2026-12-06T10:05:00.000Z",
    thread: null,
    request: {
      title: "Approve final PRD?",
      choices: [{ value: "approved" }, { value: "debate_more" }, { value: "rejected" }],
      data: {
        gateEpoch: 1,
        roundsRun: 1,
        maxExtraRounds: 2,
        remainingExtraRounds: 2,
        stopReason: "converged",
        interjectChannel: "prd-discussion:interject:run-ui-1",
        consensusCount: 1,
        stillOpenCount: 1,
        stillOpenSummary: [{ id: "I1", title: "Storage format", coupled: false }],
        budget: null,
      },
    },
  };
  const discovery = {
    requirement: "Add session tags",
    project: "/repo/t3code",
    interjectChannel: "prd-discussion:interject:run-ui-1",
    startedAtMs: 1_700_000_000_000,
    startedAtIso: "2026-12-06T10:00:00.000Z",
    moderator: {
      seatIndex: -1,
      seatId: "moderator",
      role: "editor",
      label: "Editor",
      duty: "Synthesize",
      readOnly: true,
      avatarId: "glasses-purple",
      model: { instanceId: "m-mod", model: "claude-opus" },
    },
    seats: [
      {
        seatIndex: 0,
        seatId: "reviewer",
        role: "reviewer",
        label: "Reviewer",
        duty: "Check edge cases",
        readOnly: true,
        avatarId: "magnifier-green",
        model: { instanceId: "m-1", model: "gpt-6.2" },
      },
      {
        seatIndex: 1,
        seatId: "auditor",
        role: "auditor",
        label: "Auditor",
        duty: "Audit security",
        readOnly: true,
        avatarId: "bear-graphite",
        model: { instanceId: "m-2", model: "gemini-4" },
      },
    ],
    discovery: {
      summary: "Summary text",
      background: "Bg",
      constraints: [],
      codeAnchors: [],
      unknowns: [],
    },
    threadId: "thread-disc",
  };
  const round1 = {
    round: 1,
    devilAdvocate: { seatIndex: 1, seatId: "auditor", issueIds: ["I1"] },
    appliedInterjections: [],
    turns: [
      {
        seatIndex: 1,
        seatId: "auditor",
        role: "auditor",
        label: "Auditor",
        threadId: "thread-auditor",
        modelSwitched: false,
        turn: {
          round: 1,
          stanceSummary: "Switch to JSON column",
          changedMind: true,
          devilAdvocateMode: true,
          remarks: [
            {
              issueId: "I1",
              action: "rebut" as const,
              stance: "Oppose extra table",
              changedMind: true,
              previousStance: "Support join table",
              argument: longArgument,
              evidence: [],
            },
          ],
        },
      },
    ],
    merge: {
      round: 1,
      roundSummary: "1 open issue",
      anyStanceChanged: true,
      consensus: [
        {
          id: "I2",
          title: "Tag naming",
          description: "Lowercase slug",
          coupled: false,
          status: "consensus" as const,
          positions: [],
        },
      ],
      stillOpen: [
        {
          id: "I1",
          title: "Storage format",
          description: "Join table vs JSON",
          coupled: false,
          status: "open" as const,
          positions: [],
        },
      ],
      independentConvergence: [],
      moderatorNote: "Need decision on I1",
      threadId: "thread-merge",
    },
  };

  const steps = [
    ...chunkJsonForView("discovery", discovery, ["thread-disc"]),
    ...chunkJsonForView("debate/1", round1, ["thread-auditor", "thread-merge"]),
  ].map((chunk) => ({
    name: `view/${chunk.stage}/chunk/${chunk.chunkIndex}`,
    kind: "step" as const,
    status: "completed" as const,
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: chunk,
    said: null,
    startedAt: "2026-12-06T10:00:00.000Z",
    endedAt: "2026-12-06T10:00:01.000Z",
  }));

  return {
    liveData: {
      workflows: [{ name: "prd-discussion", version: 2, triggers: [] }],
      runs: [run],
      questions: [question],
    },
    detailData: {
      run,
      steps,
      questions: [question],
      children: [],
      references: [],
    } satisfies WorkflowRunDetail,
  };
}

describe("PRD Discussion Mobile Components", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockState.goBack.mockReset();
    mockState.dispatch.mockReset();
    mockState.answerCommand.mockReset();
    mockState.answerCommand.mockResolvedValue({ _tag: "Success", value: undefined });
    mockState.signalCommandRun.mockReset();
    mockState.signalPresent = false;
    mockState.serverEnv.__filterState = undefined;
    const fixtures = buildFixtures();
    mockState.liveData = fixtures.liveData;
    mockState.detailData = fixtures.detailData;
  });

  it("renders full >8,000 char chunked debate stream, badges, and challenge preset fill", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <PrdDiscussionRoomRouteScreen
            route={{ params: { environmentId: ENV_ID, runId: "run-ui-1" } } as never}
          />,
        );
      });

      expect(container.textContent).toContain("FINAL_TAIL_MARKER");
      expect(container.textContent).toContain("Devil's advocate");
      expect(container.textContent).toContain("Changed stance: Support join table");
      expect(container.textContent).toContain("Interjection delivery activates automatically");

      const sendButton = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Send"),
      );
      expect(sendButton?.disabled).toBe(true);

      const devilPreset = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Devil's advocate",
      );
      act(() => devilPreset?.click());
      const input = container.querySelector(
        'input[aria-label="Interjection input"]',
      ) as HTMLInputElement;
      expect(input.value).toContain("站在最强反对者的角度");
    } finally {
      act(() => root.unmount());
    }
  });

  it("renders issue filter sheet and updates selected issue filter", () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <PrdDiscussionIssuesSheet
            route={{ params: { environmentId: ENV_ID, runId: "run-ui-1" } } as never}
          />,
        );
      });
      expect(container.textContent).toContain("#I1 Storage format");
      expect(container.textContent).toContain("#I2 Tag naming");

      const issueBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("#I1 Storage format"),
      );
      act(() => issueBtn?.click());
      expect(mockState.goBack).toHaveBeenCalledTimes(1);
      expect(
        (mockState.serverEnv.__filterState as { selectedIssueId: string | null }).selectedIssueId,
      ).toBe("I1");
    } finally {
      act(() => root.unmount());
    }
  });

  it("validates merge notes and submits PRD_VERDICT_V1 payload via workflows.answer", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <PrdDiscussionVerdictSheet
            route={{ params: { environmentId: ENV_ID, runId: "run-ui-1" } } as never}
          />,
        );
      });

      const mergeChip = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Merge",
      );
      act(() => mergeChip?.click());

      const submitBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Submit verdict"),
      );
      await act(async () => submitBtn?.click());
      expect(container.textContent).toContain("Enter a merge note for #I1");
      expect(mockState.answerCommand).not.toHaveBeenCalled();

      const adoptChip = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Adopt seat",
      );
      act(() => adoptChip?.click());
      await act(async () => submitBtn?.click());

      expect(mockState.answerCommand).toHaveBeenCalledTimes(1);
      const sent = mockState.answerCommand.mock.calls[0]?.[0] as {
        input: { choice: string; reason?: string };
      };
      expect(sent.input.choice).toBe("approved");
      expect(sent.input.reason?.startsWith(PRD_VERDICT_V1_PREFIX)).toBe(true);
      expect(mockState.goBack).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
    }
  });

  it("activates interjection sending seamlessly when workflows.signal is present", async () => {
    mockState.signalPresent = true;
    const { Effect } = await import("effect");
    mockState.signalCommandRun.mockImplementation((_registry: unknown, arg: unknown) =>
      Effect.succeed({ status: "buffered", arg }),
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <PrdDiscussionRoomRouteScreen
            route={{ params: { environmentId: ENV_ID, runId: "run-ui-1" } } as never}
          />,
        );
      });

      const rootCauseChip = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Root cause",
      );
      act(() => rootCauseChip?.click());

      const sendButton = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Send",
      );
      expect(sendButton?.disabled).toBe(false);
      await act(async () => sendButton?.click());

      expect(mockState.signalCommandRun).toHaveBeenCalledTimes(1);
      const sentPayload = mockState.signalCommandRun.mock.calls[0]?.[1] as {
        input: { runId: string; messageId: string; value: { kind: string; text: string } };
      };
      expect(sentPayload.input.runId).toBe("run-ui-1");
      expect(sentPayload.input.messageId).toBe("uuid-interject-test-1");
      expect(sentPayload.input.value.kind).toBe("root_cause");
    } finally {
      act(() => root.unmount());
    }
  });
});
