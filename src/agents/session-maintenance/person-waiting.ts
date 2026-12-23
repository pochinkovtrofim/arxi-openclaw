import { classifySessionStateActor } from "../../sessions/session-state-events.js";

/** A person waits on this turn: no heartbeat, cron, subagent, internal event or other session. */
export function isPersonWaitingTurn(params: {
  inputProvenance?: Parameters<typeof classifySessionStateActor>[0]["inputProvenance"];
  internalEvents?: readonly unknown[];
  sessionEffects?: "visible" | "internal";
  isSubagentLane?: boolean;
  bootstrapContextRunKind?: string;
}): boolean {
  return (
    classifySessionStateActor(params).actorType === "human" &&
    params.isSubagentLane !== true &&
    params.bootstrapContextRunKind !== "heartbeat" &&
    params.bootstrapContextRunKind !== "cron"
  );
}
