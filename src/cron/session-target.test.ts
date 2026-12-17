// Session target tests cover target resolution for cron-created sessions.
import { describe, expect, it } from "vitest";
import {
  isFreshContextCronSessionTarget,
  resolveCronCurrentSessionTarget,
  resolveCronDeliverySessionKey,
  resolveCronSessionTargetSessionKey,
} from "./session-target.js";

describe("cron session target helpers", () => {
  it("matches configured fresh-context names against named session targets only", () => {
    const names = ["arxi-proactive-steward"];
    expect(isFreshContextCronSessionTarget(names, "session: arxi-proactive-steward ")).toBe(true);
    expect(isFreshContextCronSessionTarget(names, "session:arxi-agenda")).toBe(false);
    expect(isFreshContextCronSessionTarget(names, "isolated")).toBe(false);
    expect(isFreshContextCronSessionTarget(undefined, "session:arxi-proactive-steward")).toBe(
      false,
    );
  });

  it("matches trailing * prefix wildcards for fresh-context session targets", () => {
    const names = ["arxi-proactive-steward", "arxi-interest-watch-*", "*"];
    expect(isFreshContextCronSessionTarget(names, "session:arxi-interest-watch-abc123")).toBe(true);
    expect(isFreshContextCronSessionTarget(names, "session: arxi-interest-watch-9 ")).toBe(true);
    expect(isFreshContextCronSessionTarget(names, "session:arxi-interest-watch")).toBe(false);
    expect(isFreshContextCronSessionTarget(names, "session:other-arxi-interest-watch-1")).toBe(
      false,
    );
    expect(isFreshContextCronSessionTarget(["*"], "session:anything")).toBe(false);
    expect(isFreshContextCronSessionTarget(names, "isolated")).toBe(false);
  });

  it("extracts and trims persistent session targets", () => {
    expect(resolveCronSessionTargetSessionKey("session: agent:main:telegram:direct:123 ")).toBe(
      "agent:main:telegram:direct:123",
    );
  });

  it("rejects null bytes in persistent session targets", () => {
    expect(() => resolveCronSessionTargetSessionKey("session:bad\0id")).toThrow(
      "invalid cron sessionTarget session id",
    );
  });

  it("preserves current targets when a creator session key exists", () => {
    expect(
      resolveCronCurrentSessionTarget({
        sessionTarget: "current",
        sessionKey: " agent:main:dingtalk:group:cid3tmd4xb19xjfk/wogxwy2a== ",
      }),
    ).toBe("current");
  });

  it("falls back current targets to isolated without a creator session key", () => {
    expect(resolveCronCurrentSessionTarget({ sessionTarget: "current" })).toBe("isolated");
  });

  it("prefers sessionTarget over creator sessionKey for delivery", () => {
    expect(
      resolveCronDeliverySessionKey({
        sessionTarget: "session:agent:main:telegram:direct:123",
        sessionKey: "agent:main:telegram:group:ops:sender:123",
      }),
    ).toBe("agent:main:telegram:direct:123");
  });

  it("falls back to trimmed creator sessionKey for delivery", () => {
    expect(
      resolveCronDeliverySessionKey({
        sessionTarget: "isolated",
        sessionKey: " agent:main:telegram:group:ops:sender:123 ",
      }),
    ).toBe("agent:main:telegram:group:ops:sender:123");
  });
});
