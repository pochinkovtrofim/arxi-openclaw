import { expect, it } from "vitest";
import { ErrorCodes } from "../../../../packages/gateway-protocol/src/index.js";
import { SessionTranscriptReadFenceError } from "../../../config/sessions/session-transcript-read-fence-error.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
} from "./authenticated-request-dispatch.test-support.js";

const text = "Session transcript changed during lifecycle read";

async function refusal(method: string) {
  const harness = createDispatchTestHarness({
    extraHandlers: {
      [method]: async () => {
        throw new SessionTranscriptReadFenceError(text);
      },
    },
  });
  await harness.dispatcher.dispatch(
    { type: "req", id: "refused", method, params: {} },
    createOperatorWsClient(),
  );
  return await harness.awaitResponseFrame("refused");
}

// Ro's guest never prints the text of a refusal, so a turn refused while its session is
// read was only "unlisted" there, and the host restarted a healthy Gateway for it.
it("names what refused an agent turn before its admission", async () => {
  expect(await refusal("agent")).toMatchObject({
    ok: false,
    error: {
      code: ErrorCodes.UNAVAILABLE,
      message: expect.stringContaining(text),
      details: {
        errorIdentity: {
          name: "SessionTranscriptReadFenceError",
          origin: expect.stringMatching(/^[\w.-]+:\d+$/),
        },
      },
    },
  });
});

it("leaves the refusal of another method as it is", async () => {
  const frame = await refusal("sessions.create");
  expect(frame).toMatchObject({ ok: false, error: { code: ErrorCodes.UNAVAILABLE } });
  expect(frame.error?.details).toBeUndefined();
});
