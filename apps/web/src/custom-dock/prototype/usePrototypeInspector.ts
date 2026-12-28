import {
  createInspectLedger,
  prototypeInspectRequestMessage,
  prototypeReportStateMessage,
  readPrototypeInspectResult,
  readPrototypePageState,
  type InspectLedger,
  type PrototypeInspectPoint,
  type PrototypePageState,
} from "@t3tools/shared/htmlRender";
import { useRef, useState } from "react";

import { postMessageFrom } from "../../components/files/BrowserDocumentFrame";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import {
  samePrototypePageState,
  type AnnotationBaseSize,
  type AnnotationBox,
} from "../core/prototypes";
import { usePrototypeStoreApi } from "./prototypeStore";

export function usePrototypeInspector(onState: (state: PrototypePageState) => void) {
  const view = useOwnerWindow();
  const store = usePrototypeStoreApi();
  const frame = useRef<HTMLIFrameElement | null>(null);
  const ledger = useRef<InspectLedger | null>(null);
  const handleState = useStableCallback(onState);
  const post = useStableCallback((message: unknown) => {
    const page = frame.current?.contentWindow ?? null;
    if (page !== null) postMessageFrom(view, page, message);
  });
  const attach = useStableCallback((node: HTMLElement | null) => {
    const element = node?.querySelector("iframe") ?? null;
    if (element === null) return undefined;
    frame.current = element;
    const requests = createInspectLedger();
    ledger.current = requests;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== element.contentWindow) return;
      const state = readPrototypePageState(event.data);
      if (state !== undefined) {
        handleState(state);
        return;
      }
      const result = readPrototypeInspectResult(event.data);
      if (result === undefined || !requests.consume(result.requestId)) return;
      store.getState().applyInspectResult(result.requestId, result);
      handleState(result.state);
    };
    const onLoad = () => {
      requests.clear();
      post(prototypeReportStateMessage());
    };
    view.addEventListener("message", onMessage);
    element.addEventListener("load", onLoad);
    onLoad();
    return () => {
      view.removeEventListener("message", onMessage);
      element.removeEventListener("load", onLoad);
      requests.clear();
      if (ledger.current === requests) ledger.current = null;
      if (frame.current === element) frame.current = null;
    };
  });
  const inspect = useStableCallback(
    (
      requestId: string,
      box: AnnotationBox,
      point?: PrototypeInspectPoint | undefined,
      pageSize?: AnnotationBaseSize | undefined,
    ) => {
      ledger.current?.register(requestId);
      post(prototypeInspectRequestMessage(requestId, box, point, pageSize));
    },
  );
  return { attach, inspect };
}

export function usePrototypePageState() {
  const [stored, setStored] = useState<{
    readonly forKey: string;
    readonly state: PrototypePageState;
  } | null>(null);
  const onPageState = useStableCallback((forKey: string, next: PrototypePageState) => {
    setStored((previous) =>
      previous !== null &&
      previous.forKey === forKey &&
      samePrototypePageState(previous.state, next)
        ? previous
        : { forKey, state: next },
    );
  });
  return [stored, onPageState] as const;
}
