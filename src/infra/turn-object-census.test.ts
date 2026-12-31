import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { it } from "vitest";
import { nativeProcessTestEntrypoints } from "./native-process-runtime.test-support.js";
import { resolveNodeRuntimeExecutable } from "./node-runtime-executable.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";

it("collects unused targets with the census off or on, including replies with retained signals", async () => {
  const child = resolveRuntimeWorkerUrl(nativeProcessTestEntrypoints.turnObjectCensus);
  await promisify(execFile)(
    expectDefined(resolveNodeRuntimeExecutable(), "Node runtime executable"),
    ["--expose-gc", ...resolveRuntimeWorkerArgv(child)],
    { timeout: 45_000 },
  );
}, 50_000);
