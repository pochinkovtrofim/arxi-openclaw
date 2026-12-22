import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeTempWorkspace } from "../test-helpers/workspace.js";
import { loadPluginManifest } from "./manifest.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function load(reservesSkillNames: unknown) {
  const dir = await makeTempWorkspace("openclaw-reserved-skill-names-");
  dirs.push(dir);
  await fs.writeFile(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id: "demo", configSchema: { type: "object" }, reservesSkillNames }),
  );
  return loadPluginManifest(dir);
}

it("reads reservesSkillNames as a plain yes or no", async () => {
  expect(await load(true)).toMatchObject({ ok: true, manifest: { reservesSkillNames: true } });
  for (const value of [false, undefined]) {
    const result = await load(value);
    expect(result.ok && result.manifest.reservesSkillNames).toBeUndefined();
  }
  expect(await load("yes")).toMatchObject({ ok: false });
});
