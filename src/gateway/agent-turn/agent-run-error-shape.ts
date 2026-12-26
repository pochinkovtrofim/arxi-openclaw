import type { ErrorShape } from "../../../packages/gateway-protocol/src/index.js";
import { describeAgentRunErrorIdentity } from "../../agents/agent-run-error-identity.js";
import { errorShapeFromError } from "../error-shape.js";

/**
 * An agent run's untyped failure, with its bounded identity (kind of error,
 * where it was thrown) in `details.errorIdentity`. A client that must not read
 * the error text, such as Ro's guest, can still name it; typed details stay as
 * their owner wrote them.
 */
export function agentRunErrorShapeFromError(
  code: Parameters<typeof errorShapeFromError>[0],
  error: unknown,
  opts?: Parameters<typeof errorShapeFromError>[2],
): ErrorShape {
  const shape = errorShapeFromError(code, error, opts);
  if (shape.details !== undefined) {
    return shape;
  }
  const errorIdentity = describeAgentRunErrorIdentity({ error });
  if (errorIdentity) {
    // The same object: errorShapeFromError keyed its display diagnostic to it.
    shape.details = { errorIdentity };
  }
  return shape;
}
