import { validateAgentParams } from "../../../packages/gateway-protocol/src/index.js";
import { captureExternalSessionCommitGuard } from "../../config/sessions/session-source-authority.js";
import type { PreflightStepMoment } from "../../infra/diagnostic-events.js";
import {
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { prepareAgentRequestPreflight } from "../agent-turn/agent-request-preflight.js";
import { createAgentTurnService } from "../agent-turn/agent-turn-service.js";
import { createAgentTurnIo } from "../agent-turn/io.js";
import { captureAgentTurnPrincipal, resolveAgentTurnRunObserver } from "../agent-turn/principal.js";
import { MODEL_RUN_OUTPUT } from "../events.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { captureGatewayClientUploadCommitGuard } from "../upload-policy.js";
import type { AgentRunRequest } from "./agent-request-types.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const agentRunHandler: GatewayRequestHandlers["agent"] = async ({
  req: { id: requestId },
  params,
  respond,
  context,
  client,
  isWebchatConnect,
  hasCurrentClientAuthority,
  sessionMutationCommitGuard,
  frameReceipt: frame,
}) => {
  // A request read off a socket starts the turn's clock there: frame admission and
  // authorization ran before this handler did.
  const handlerEnteredAt = Date.now();
  const rpcReceivedAt =
    frame && frame.receivedAt <= handlerEnteredAt ? frame.receivedAt : handlerEnteredAt;
  const receiptSteps: PreflightStepMoment[] = frame
    ? [...frame.steps, { step: "handler_entry", at: handlerEnteredAt }]
    : [];
  const activeDiagnosticTrace = getActiveDiagnosticTraceContext();
  const diagnosticTrace = activeDiagnosticTrace
    ? freezeDiagnosticTraceContext(activeDiagnosticTrace)
    : undefined;
  const assertUploadAllowed = captureGatewayClientUploadCommitGuard({
    method: "agent",
    requestParams: params,
    client,
    context,
  });
  const assertAdmissionCurrent = captureExternalSessionCommitGuard(sessionMutationCommitGuard);
  assertAdmissionCurrent?.();
  if (!assertValidParams(params, validateAgentParams, "agent", respond)) {
    return;
  }
  const request = params as AgentRunRequest;
  const recipient =
    request.modelRun && client?.connId && client.connect.caps?.includes(MODEL_RUN_OUTPUT)
      ? new Set([client.connId])
      : undefined;
  const io = createAgentTurnIo(
    respond,
    recipient
      ? {
          signal: client?.connectionSignal,
          send: () => context.broadcastToConnIds(MODEL_RUN_OUTPUT, { requestId }, recipient),
        }
      : undefined,
  );
  const principal = captureAgentTurnPrincipal(client);
  const preflight = await prepareAgentRequestPreflight({ request, context, client: principal, io });
  if (!preflight) {
    return;
  }
  const onRunObserved = resolveAgentTurnRunObserver({
    principal,
    registerToolEventRecipient: context.registerToolEventRecipient,
  });
  try {
    await createAgentTurnService({ context, isWebchatConnect }).startTurn({
      assertAdmissionCurrent,
      assertInputCommitAllowed: assertUploadAllowed,
      hasCurrentClientAuthority,
      preflight,
      principal,
      io,
      onRunObserved,
      diagnosticTrace,
      rpcReceivedAt,
      receiptSteps,
    });
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      respond(false, undefined, error.error);
      return;
    }
    throw error;
  }
};
