import type { GetReplyOptions } from "./get-reply-options.types.js";

/** Host-owned silence, event custody and automation grants; a plugin can never pass them. */
const HOST_ONLY_REPLY_OPTIONS = [
  "replyExpectation",
  "internalEventExecution",
  "onReplyOperationAdmitted",
  "onReplyOperationOwned",
  "cronCreatorAuthorityCapability",
  "cronFailureRepair",
] as const;

type PublicReplyOptions<T> = T extends undefined
  ? undefined
  : Omit<T, (typeof HOST_ONLY_REPLY_OPTIONS)[number] | "assertChannelAuthority">;

type PublicReplyFunction<T> = T extends (params: infer P) => infer R
  ? (params: PublicReplyParams<P>) => R
  : T;

type PublicReplyResolver<T> = T extends (
  ctx: infer C,
  options?: infer O,
  config?: infer F,
) => infer R
  ? (ctx: C, options?: PublicReplyOptions<O>, config?: F) => R
  : T;

export type PublicReplyParams<T> = {
  [K in keyof T]: K extends "replyOptions"
    ? PublicReplyOptions<T[K]>
    : K extends "replyResolver"
      ? PublicReplyResolver<T[K]>
      : K extends "dispatchReplyFromConfig" | "dispatchReplyWithBufferedBlockDispatcher"
        ? PublicReplyFunction<T[K]>
        : T[K];
};

export function publicReplyOptions(
  options: GetReplyOptions | undefined,
): GetReplyOptions | undefined {
  if (!options) {
    return undefined;
  }
  const publicOptions = { ...options };
  for (const key of HOST_ONLY_REPLY_OPTIONS) {
    Reflect.deleteProperty(publicOptions, key);
  }
  return publicOptions;
}

export function publicChannelTurn<T extends object>(
  turn: T & { replyOptions?: GetReplyOptions },
): Omit<T, "replyOptions"> & { replyOptions?: GetReplyOptions } {
  return { ...turn, replyOptions: publicReplyOptions(turn.replyOptions) };
}
