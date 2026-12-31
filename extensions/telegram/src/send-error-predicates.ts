import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const TELEGRAM_CAPTION_TOO_LONG_RE = /caption is too long/i;
const TELEGRAM_PHOTO_DOCUMENT_ERROR_PATTERN = "\\b(?:PHOTO_INVALID_DIMENSIONS|PHOTO_TOO_BIG)\\b";
const TELEGRAM_VOICE_FORBIDDEN_MARKER = "VOICE_MESSAGES_FORBIDDEN";

function resolveTelegramErrorDescription(error: unknown): string {
  return isRecord(error) && typeof error.description === "string"
    ? error.description
    : formatErrorMessage(error);
}

export function isTelegramMessageTooLongError(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.error_code === 400 &&
    (error.method === "sendMessage" || error.method === "editMessageText") &&
    typeof error.description === "string" &&
    /\b(?:message is too long|MESSAGE_TOO_LONG)\b/iu.test(error.description)
  );
}

export function isTelegramCaptionTooLongError(error: unknown): boolean {
  return TELEGRAM_CAPTION_TOO_LONG_RE.test(resolveTelegramErrorDescription(error));
}

export function isTelegramPhotoLimitError(error: unknown): boolean {
  return new RegExp(TELEGRAM_PHOTO_DOCUMENT_ERROR_PATTERN, "i").test(
    resolveTelegramErrorDescription(error),
  );
}

export function isTelegramVoiceMessagesForbiddenError(error: unknown): boolean {
  return resolveTelegramErrorDescription(error).includes(TELEGRAM_VOICE_FORBIDDEN_MARKER);
}
