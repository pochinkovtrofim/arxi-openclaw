import { expect, it } from "vitest";
import { prepareToolLauncher } from "./tool-launcher.js";

it("starts a native tool through the host launcher only when one is configured on Linux", () => {
  const launcher = "/opt/arxi/arxi-tool-exec";
  const env = { OPENCLAW_TOOL_LAUNCHER: launcher };
  const linux = process.platform === "linux";
  expect(prepareToolLauncher("/bin/sh", ["-c", "true"], env)).toEqual(
    linux
      ? { command: launcher, args: ["--", "/bin/sh", "-c", "true"] }
      : { command: "/bin/sh", args: ["-c", "true"] },
  );
  expect(prepareToolLauncher(launcher, ["--", "/bin/sh"], env)).toEqual({
    command: launcher,
    args: ["--", "/bin/sh"],
  });
  expect(prepareToolLauncher("/bin/sh", [], {})).toEqual({ command: "/bin/sh", args: [] });
  expect(
    prepareToolLauncher("/bin/sh", [], { OPENCLAW_TOOL_LAUNCHER: "relative-launcher" }),
  ).toEqual({
    command: "/bin/sh",
    args: [],
  });
});
