import type { OpenClawConfig } from "../config/types.openclaw.js";

// Image sanitization limits shared by tools and provider payload builders.
export type ImageSanitizationLimits = {
  maxDimensionPx?: number;
  maxBytes?: number;
};

export const DEFAULT_IMAGE_MAX_DIMENSION_PX = 1200;
export const DEFAULT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
// Byte target for tool images sent to a CLI harness over loopback MCP. The
// harness keeps them in its own history and drops the oldest once a request's
// media passes its cap, which rewrites the prompt cache (Ro: platform/docs/claude-code.md).
export const LOOPBACK_TOOL_IMAGE_MAX_BYTES = 160 * 1024;

export const MIN_SHRINK_IMAGE_DIMENSION_PX = 512;
export const MIN_SHRINK_IMAGE_BYTES = 256 * 1024;

export function resolveImageSanitizationLimits(
  cfg?: OpenClawConfig,
  override?: ImageSanitizationLimits,
): ImageSanitizationLimits {
  const configured = cfg?.agents?.defaults?.imageMaxDimensionPx;
  const maxDimensionPx =
    configured !== undefined && override?.maxDimensionPx !== undefined
      ? Math.min(configured, override.maxDimensionPx)
      : (override?.maxDimensionPx ?? configured);
  return {
    ...(maxDimensionPx !== undefined ? { maxDimensionPx } : {}),
    ...(override?.maxBytes !== undefined ? { maxBytes: override.maxBytes } : {}),
  };
}

/** Computes a strictly tighter COW sanitization limit after a provider image size/dimension rejection. */
export function resolveShrunkImageLimits(params: {
  current?: ImageSanitizationLimits;
  reportedMaxDimensionPx?: number;
  reportedMaxMb?: number;
}): ImageSanitizationLimits {
  const currentDim = params.current?.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX;
  const reportedDim =
    params.reportedMaxDimensionPx !== undefined &&
    Number.isFinite(params.reportedMaxDimensionPx) &&
    params.reportedMaxDimensionPx > 0
      ? Math.floor(params.reportedMaxDimensionPx * 0.75)
      : currentDim;
  const maxDimensionPx = Math.max(
    MIN_SHRINK_IMAGE_DIMENSION_PX,
    Math.min(Math.floor(currentDim * 0.75), reportedDim),
  );

  const currentBytes = params.current?.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES;
  const reportedBytes =
    params.reportedMaxMb !== undefined &&
    Number.isFinite(params.reportedMaxMb) &&
    params.reportedMaxMb > 0
      ? Math.floor(params.reportedMaxMb * 1024 * 1024 * 0.75)
      : currentBytes;
  const maxBytes = Math.max(
    MIN_SHRINK_IMAGE_BYTES,
    Math.min(Math.floor(currentBytes * 0.6), reportedBytes),
  );

  return { maxDimensionPx, maxBytes };
}
