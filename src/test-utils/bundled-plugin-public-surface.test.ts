import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const TEST_FILE = /\.(?:test|test-support|test-helpers|test-harness)\.tsx?$/u;
// Lanes this fork does not run: the private QA plugins, and PostgreSQL with workboard and team-reports.
const OTHER_LANES = [
  path.join("test", "e2e", "qa-lab"),
  path.join("src", "infra", "database-engine"),
];
const LOADED = /\w*BundledPlugin\w*(?:<[^()]*>)?\(\s*\{[^}]*?\bpluginId:\s*"([a-z0-9-]+)"/gsu;
const PLUGIN_PATHS = [
  /["'`](?:\.\.\/)+extensions\/(?:([a-z0-9-]+)(?=[/"'`])|\$\{)/gu,
  /\bresolve\(\s*"extensions\/([a-z0-9-]+)/gu,
  /(?:\bresolve\(|\bprocess\.cwd\(\),)\s*"extensions",\s*(?:"([a-z0-9-]+)"|\w)/gu,
];
const FACADE_CALL = /\bloadBundledPluginFacade(?=[<(])/gu;
const NAMED = /\bpluginId:\s*"/u;

/** A test of a removed plugin fails at load, so every other test in its file stops running too. */
it("loads only plugins this repository has, each by its name", () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const files = ["src", "test"]
    .flatMap((root) =>
      fs
        .readdirSync(path.join(repoRoot, root), { encoding: "utf8", recursive: true })
        .map((file) => path.join(root, file)),
    )
    .filter((file) => TEST_FILE.test(file) && !OTHER_LANES.some((lane) => file.startsWith(lane)));
  const missing: string[] = [];
  const unnamed: string[] = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    for (const { 0: text, 1: id } of [LOADED, ...PLUGIN_PATHS].flatMap((pattern) => [
      ...source.matchAll(pattern),
    ])) {
      if (!id) {
        unnamed.push(`${file}: ${text}`);
      } else if (!fs.existsSync(path.join(repoRoot, "extensions", id))) {
        missing.push(`${file}: ${id}`);
      }
    }
    for (const { index } of source.matchAll(FACADE_CALL)) {
      if (
        !NAMED.test(
          source.slice(index, source.indexOf("})", source.indexOf("artifactBasename", index))),
        )
      ) {
        unnamed.push(`${file}: ${source.slice(index, index + 80)}`);
      }
    }
  }
  expect(files.length).toBeGreaterThan(1_000);
  expect(missing).toEqual([]);
  expect(unnamed).toEqual([]);
});
