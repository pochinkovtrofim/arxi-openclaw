import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTempDirs, makeTempDir } from "../../../test/helpers/temp-dir.js";
import type { SessionEntry } from "../../config/sessions.js";

const applyMediaUnderstanding = vi.hoisted(() => vi.fn());
const supportsImages = vi.hoisted(() => vi.fn(async () => true));

vi.mock("../../media-understanding/apply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../media-understanding/apply.js")>()),
  applyMediaUnderstanding,
}));
vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  resolveGatewayModelSupportsImages: supportsImages,
}));

import { prepareAgentSteerContent } from "./agent-steer-content.js";

const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const photo = { type: "image", mimeType: "image/png", fileName: "square.png", content: pixel };
const note = {
  type: "document",
  mimeType: "text/plain",
  fileName: "dates.txt",
  content: Buffer.from("Friday to Sunday").toString("base64"),
};
const voice = {
  type: "audio",
  mimeType: "audio/ogg",
  fileName: "voice.ogg",
  content: Buffer.from("OggS\0voice").toString("base64"),
  durationMs: 1_000,
};
const tempDirs: string[] = [];
let inbound: string;

beforeEach(() => {
  const state = makeTempDir(tempDirs, "openclaw-steer-content-");
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  inbound = path.join(state, "media", "inbound");
  applyMediaUnderstanding.mockReset();
  supportsImages.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs(tempDirs);
});

function prepare(attachments?: object[], entry: Partial<SessionEntry> = {}) {
  return prepareAgentSteerContent({
    request: { message: "Closer to this square.", ...(attachments ? { attachments } : {}) },
    cfg: {},
    context: {
      logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      loadGatewayModelCatalog: async () => [],
    },
    sessionKey: "agent:main:main",
    agentId: "main",
    entry: { sessionId: "session", updatedAt: 1, ...entry },
  });
}

async function joined(attachments?: object[]) {
  const content = await prepare(attachments);
  if ("refused" in content) {
    throw new Error(content.refused);
  }
  return content;
}

const savedFiles = () => fs.readdir(inbound).catch(() => []);

it("leaves a text without files as it is", async () => {
  expect(await joined()).toMatchObject({
    message: "Closer to this square.",
    transcript: { text: "Closer to this square." },
  });
  expect(supportsImages).not.toHaveBeenCalled();
  const folder = { deviceFolder: {} } as Partial<SessionEntry>;
  expect(await prepare(undefined, folder)).toMatchObject({ message: "Closer to this square." });
  expect(await prepare([note], folder)).toEqual({ refused: "attachments_unsupported" });
});

it("gives the model the picture and the path of the file, and the transcript both", async () => {
  const content = await joined([photo, note]);

  expect(content.message).toMatch(
    /^Closer to this square\.\n\[media attached: media:\/\/inbound\/dates.*\.txt\]$/,
  );
  expect(content.images).toEqual([{ type: "image", data: pixel, mimeType: "image/png" }]);
  expect(content.imageOrder).toEqual(["inline"]);
  expect(content.transcript).toMatchObject({
    text: "Closer to this square.",
    media: [{ kind: "image", fileName: "square.png" }, { fileName: "dates.txt" }],
    mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
  });
  expect(await savedFiles()).toHaveLength(2);

  await content.discard();
  expect(await savedFiles()).toEqual([]);
});

it("gives the model a recording as its words", async () => {
  applyMediaUnderstanding.mockImplementation(async ({ ctx }) => {
    ctx.BodyForAgent = "[Audio]\nTranscript:\nstop looking";
    return { appliedAudio: true };
  });

  const content = await joined([voice]);

  expect(content.message).toBe("[Audio]\nTranscript:\nstop looking");
  expect(content.transcript.text).toBe("[Audio]\nTranscript:\nstop looking");
  expect(content.transcript.media).toMatchObject([{ kind: "audio" }]);
  expect(content.media).toEqual([]);
});

it.each([
  ["nobody could transcribe the recording", async () => ({ appliedAudio: false })],
  [
    "the transcription failed",
    async () => {
      throw new Error("no connection");
    },
  ],
])("leaves the message to its own turn when %s", async (_name, understand) => {
  applyMediaUnderstanding.mockImplementation(understand);

  expect(await prepare([note, voice])).toEqual({ refused: "audio_not_understood" });
  expect(await savedFiles()).toEqual([]);
});

it("leaves several recordings to their own turn, since one transcript would hide the rest", async () => {
  applyMediaUnderstanding.mockResolvedValue({ appliedAudio: true });

  expect(await prepare([voice, { ...voice, fileName: "second.ogg" }])).toEqual({
    refused: "audio_not_understood",
  });
  expect(applyMediaUnderstanding).not.toHaveBeenCalled();
  expect(await savedFiles()).toEqual([]);
});

it("leaves to its own turn what the running model or this session cannot take", async () => {
  supportsImages.mockResolvedValue(false);
  expect(await prepare([photo])).toEqual({ refused: "image_input_unsupported" });
  expect(await savedFiles()).toEqual([]);
  supportsImages.mockResolvedValue(true);
  expect(await prepare([{ type: "image", fileName: "lost.png" }])).toEqual({
    refused: "attachments_unsupported",
  });
  expect(await prepare([{ ...note, content: "" }])).toEqual({ refused: "attachments_unreadable" });
});
