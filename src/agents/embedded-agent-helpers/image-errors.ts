const IMAGE_DIMENSION_ERROR_RE =
  /(?:image dimensions exceed max allowed size(?: for many-image requests)?|max(?:imum)? image dimension(?:s)?(?: exceeded)?|total pixels exceed(?:s)?(?: limit)?):\s*(\d+)\s*pixels/i;
const IMAGE_DIMENSION_LIMIT_FALLBACK_RE = /(\d{3,5})\s*(?:px|pixels)\b/i;
const IMAGE_DIMENSION_PATH_RE = /messages\.(\d+)\.content\.(\d+)\.image/i;
const IMAGE_SIZE_ERROR_RE = /image exceeds\s*(\d+(?:\.\d+)?)\s*(mb|kb|bytes)/i;
const IMAGE_SIZE_FALLBACK_RE = /(\d+(?:\.\d+)?)\s*(mb|kb)\b/i;

export function parseImageDimensionError(raw: string): {
  maxDimensionPx?: number;
  messageIndex?: number;
  contentIndex?: number;
} | null {
  if (
    !/image dimensions exceed max allowed size|image(?:'s)? dimensions? exceed|total pixels exceed|max(?:imum)? image (?:dimensions?|resolution)/i.test(
      raw,
    )
  ) {
    return null;
  }
  const limitMatch = raw.match(IMAGE_DIMENSION_ERROR_RE) ?? raw.match(IMAGE_DIMENSION_LIMIT_FALLBACK_RE);
  const pathMatch = raw.match(IMAGE_DIMENSION_PATH_RE);
  return {
    maxDimensionPx: limitMatch?.[1] ? Number.parseInt(limitMatch[1], 10) : undefined,
    messageIndex: pathMatch?.[1] ? Number.parseInt(pathMatch[1], 10) : undefined,
    contentIndex: pathMatch?.[2] ? Number.parseInt(pathMatch[2], 10) : undefined,
  };
}

export function isImageDimensionErrorMessage(raw: string): boolean {
  return Boolean(parseImageDimensionError(raw));
}

function toMaxMb(value: number, unit: string | undefined): number {
  const normalized = unit?.toLowerCase();
  if (normalized === "kb") {
    return value / 1024;
  }
  if (normalized === "bytes") {
    return value / (1024 * 1024);
  }
  return value;
}

export function parseImageSizeError(raw: string): {
  maxMb?: number;
} | null {
  if (!/(?:image exceeds[\s\S]*(?:mb|kb|bytes)|image_too_large|image (?:payload |file )?too large)/i.test(raw)) {
    return null;
  }
  const match = raw.match(IMAGE_SIZE_ERROR_RE) ?? raw.match(IMAGE_SIZE_FALLBACK_RE);
  return {
    maxMb: match?.[1] ? toMaxMb(Number.parseFloat(match[1]), match[2]) : undefined,
  };
}

export function isImageSizeError(errorMessage?: string): boolean {
  return Boolean(errorMessage && parseImageSizeError(errorMessage));
}
