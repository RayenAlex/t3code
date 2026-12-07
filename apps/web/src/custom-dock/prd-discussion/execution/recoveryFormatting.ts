import type { useGT } from "gt-react";

function formatRecoveryFailureDetail(detail: string, gt: ReturnType<typeof useGT>): string {
  const trimmed = detail.trim();
  if (trimmed === "interrupted") return gt`interrupted`;
  if (trimmed === "timed out") return gt`timed out`;
  const timeoutAndRunningMatch =
    /^it was not done after (.+?): its turn ended without its result, and the agent may still be at work on its thread$/u.exec(
      trimmed,
    );
  if (timeoutAndRunningMatch !== null) {
    const duration = timeoutAndRunningMatch[1]!;
    return gt`did not finish within ${duration}; its turn ended without a result and the agent may still be running`;
  }
  const timeoutMatch = /^it was not done after (.+)$/u.exec(trimmed);
  if (timeoutMatch !== null) {
    const duration = timeoutMatch[1]!;
    return gt`did not finish within ${duration}`;
  }
  return trimmed;
}

export function formatRecoveryFailureReason(reason: string, gt: ReturnType<typeof useGT>): string {
  let core = reason.trim();
  if (core === "") return core;

  let stopFailedSuffix = "";
  const stopFailedMarker = "; its turn could not be stopped";
  if (core.endsWith(stopFailedMarker)) {
    core = core.slice(0, -stopFailedMarker.length).trimEnd();
    stopFailedSuffix = gt`; the running turn could not be stopped`;
  }

  let askAgainSuffix = "";
  const askAgainMarker = ", and it could not be asked again: ";
  const askAgainIndex = core.indexOf(askAgainMarker);
  if (askAgainIndex !== -1) {
    const tail = core.slice(askAgainIndex + askAgainMarker.length).trim();
    core = core.slice(0, askAgainIndex).trimEnd();
    const localizedTail = formatRecoveryFailureDetail(tail, gt);
    askAgainSuffix = gt`; follow-up request also failed: ${localizedTail}`;
  }

  let formattedCore = core;
  const stoppedPrefix = "the agent's turn was stopped: ";
  const cutShortPrefix = "the agent's turn was cut short: ";
  const startFailedPrefix = "the agent could not be started: ";
  const resultMismatchPrefix = "the agent's result did not fit: ";
  const noResultExact = "the agent did not return a result: its turn ended with none accepted";

  if (core.startsWith(stoppedPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(stoppedPrefix.length), gt);
    formattedCore = gt`Agent turn stopped: ${detail}`;
  } else if (core.startsWith(cutShortPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(cutShortPrefix.length), gt);
    formattedCore = gt`Agent turn cut short: ${detail}`;
  } else if (core.startsWith(startFailedPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(startFailedPrefix.length), gt);
    formattedCore = gt`Could not start agent: ${detail}`;
  } else if (core.startsWith(resultMismatchPrefix)) {
    const detail = formatRecoveryFailureDetail(core.slice(resultMismatchPrefix.length), gt);
    formattedCore = gt`Agent output did not match the expected format: ${detail}`;
  } else if (core === noResultExact) {
    formattedCore = gt`Agent finished without submitting an accepted result.`;
  }

  return `${formattedCore}${askAgainSuffix}${stopFailedSuffix}`;
}
