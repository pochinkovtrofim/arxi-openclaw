import type { AgentSteerParams } from "../../../packages/gateway-protocol/src/index.js";
import { hasInboundAudio } from "../../auto-reply/reply/inbound-media.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MediaFact } from "../../media/media-facts.js";
import type { PromptImageOrderEntry } from "../../media/prompt-image-order.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { resolveChatAttachmentMaxBytes } from "../chat-attachment-policy.js";
import {
  discardPreparedInboundMedia,
  INLINE_IMAGE_DURABLE_OMISSION_MARKER,
  logAttachmentFailure,
  parseMessageWithAttachments,
  persistInboundImagesForTranscript,
  type ChatImageContent,
} from "../chat-attachments.js";
import {
  normalizeRpcAttachmentsToChatAttachments,
  type RpcAttachmentInput,
} from "../server-methods/attachment-normalize.js";
import type { GatewayRequestContext } from "../server-methods/shared-types.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import { resolveGatewayModelSupportsImages } from "../session-utils.js";
import { formatForLog } from "../ws-log.js";
import { applyAgentAudioUnderstanding } from "./agent-audio-understanding.js";

export type AgentSteerContentContext = Pick<
  GatewayRequestContext,
  "logGateway" | "loadGatewayModelCatalog" | "loadGatewayModelCatalogSnapshot"
>;

type AgentSteerContent = {
  /** What the model reads. */
  message: string;
  transcript: Pick<UserTurnInput, "text" | "media" | "mediaImageLayout">;
  images?: ChatImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  media?: MediaFact[];
  /** Deletes the saved files of a message that did not join. */
  discard: () => Promise<void>;
};

/**
 * Turns the files of a joining message into what the run's next model step reads, as the
 * `agent` method does for a message that opens a run. Whatever needs more than that (a
 * recording nobody could transcribe, a picture the model cannot see) is left to that method.
 */
export async function prepareAgentSteerContent(params: {
  request: Pick<AgentSteerParams, "message" | "attachments">;
  cfg: OpenClawConfig;
  context: AgentSteerContentContext;
  sessionKey: string;
  agentId: string;
  entry: SessionEntry;
}): Promise<AgentSteerContent | { refused: string }> {
  const { request, cfg, context, sessionKey, agentId, entry } = params;
  const attachments = normalizeRpcAttachmentsToChatAttachments(
    request.attachments as RpcAttachmentInput[] | undefined,
  );
  if (!request.attachments?.length) {
    return {
      message: request.message,
      transcript: { text: request.message },
      discard: async () => {},
    };
  }
  if (attachments.length !== request.attachments.length || entry.deviceFolder) {
    return { refused: "attachments_unsupported" };
  }
  const log = context.logGateway;
  const model = await resolveGatewaySessionTurnModelRef({ cfg, agentId, sessionKey, entry });
  const supportsImages = await resolveGatewayModelSupportsImages({
    loadGatewayModelCatalog: context.loadGatewayModelCatalog,
    loadGatewayModelCatalogSnapshot: context.loadGatewayModelCatalogSnapshot,
    agentId,
    ...model,
  });
  let parsed: Awaited<ReturnType<typeof parseMessageWithAttachments>>;
  try {
    parsed = await parseMessageWithAttachments(request.message.trim(), attachments, {
      maxBytes: resolveChatAttachmentMaxBytes(cfg),
      log,
      supportsImages,
      deferMediaProbe: true,
    });
  } catch (error) {
    logAttachmentFailure(log, "agent.steer attachment parse failed", error);
    return { refused: "attachments_unreadable" };
  }
  const { images, imageOrder, offloadedRefs, probedMedia } = parsed;
  const refuse = async (refused: string) => {
    await discardPreparedInboundMedia(offloadedRefs, log);
    return { refused };
  };
  if (!supportsImages && offloadedRefs.some((ref) => ref.mimeType.startsWith("image/"))) {
    return refuse("image_input_unsupported");
  }
  let message = parsed.message.trim();
  let text = request.message;
  const recordings = parsed.media.filter((fact) => hasInboundAudio({ media: [fact] }));
  if (recordings.length > 1) {
    // One transcript among several counts as understood, so the rest would go unread.
    return refuse("audio_not_understood");
  }
  if (recordings.length === 1) {
    const understood = await applyAgentAudioUnderstanding({
      cfg,
      agentId,
      sessionKey,
      message,
      media: parsed.media,
    }).catch((error: unknown) => {
      log.warn(`agent.steer audio understanding failed: ${formatForLog(error)}`);
      return undefined;
    });
    if (!understood?.applied) {
      return refuse("audio_not_understood");
    }
    message = understood.message;
    text = understood.message;
  }
  const media = (await probedMedia) ?? parsed.media;
  const saved = await persistInboundImagesForTranscript({
    images,
    offloadedRefs,
    log,
    logContext: "agent.steer",
  });
  const slots = saved.entries.flatMap((entryOf, factIndex) =>
    entryOf.imageKind ? [{ kind: entryOf.imageKind, factIndex }] : [],
  );
  return {
    message,
    transcript: {
      text:
        saved.omission === "inline-image-save-failed"
          ? `${text}\n${INLINE_IMAGE_DURABLE_OMISSION_MARKER}`
          : text,
      media: saved.entries.map(({ fact }) => fact),
      ...(slots.length > 0 ? { mediaImageLayout: { slots } } : {}),
    },
    ...(images.length > 0 ? { images } : {}),
    ...(imageOrder.length > 0 ? { imageOrder } : {}),
    // The model reads a recording as its transcript: no runtime takes sound into a running turn.
    media: media.filter((fact) => !hasInboundAudio({ media: [fact] })),
    discard: () => discardPreparedInboundMedia(saved.entries, log),
  };
}
