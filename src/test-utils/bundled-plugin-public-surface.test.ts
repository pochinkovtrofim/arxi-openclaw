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
// Discovery pointed at this repository's plugins: what the file selects or configures is real.
const REPOSITORY_PLUGINS = new RegExp(
  [
    String.raw`\bresolve\(\s*"extensions"\s*\)`,
    String.raw`\(\s*process\.cwd\(\),\s*"extensions"\s*\)`,
    String.raw`["'\x60](?:\.\.\/)+extensions\/?["'\x60]`,
    String.raw`\bresolveBundledDirFromPackageRoot\(`,
  ].join("|"),
  "u",
);
const SELECTED = /\b(onlyPluginIds|pluginIds|allow)\s*:\s*\[([^\]]*)\]/gu;
const ENTRIES = /\bentries\s*:\s*\{/gu;
const ENTRY_KEY = /\s*"?([a-z0-9][a-z0-9-]*)"?\s*:/uy;
const QUOTED_ID = /"([a-z0-9][a-z0-9-]*)"/gu;
const PLUGINS_OBJECT = /\bplugins"?\??\s*[:=]\s*$/u;
// It configures a plugin that only its candidate build carries.
const ABSENT_BY_DESIGN = new Map([
  [path.join("src", "infra", "state-migrations.caller-mode.test.ts"), ["candidate-plugin"]],
]);

function insidePluginsObject(source: string, index: number): boolean {
  let depth = 0;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const char = source[cursor]!;
    if ("}])".includes(char)) {
      depth += 1;
    } else if ("{[(".includes(char)) {
      if (depth === 0) {
        return char === "{" && PLUGINS_OBJECT.test(source.slice(Math.max(0, cursor - 40), cursor));
      }
      depth -= 1;
    }
  }
  return false;
}

function entryKeys(source: string, start: number): string[] {
  const keys: string[] = [];
  let depth = 1;
  let atKey = true;
  for (let cursor = start; cursor < source.length && depth > 0; cursor += 1) {
    if (depth === 1 && atKey) {
      ENTRY_KEY.lastIndex = cursor;
      const key = ENTRY_KEY.exec(source)?.[1];
      if (key) {
        keys.push(key);
      }
      atKey = false;
    }
    const char = source[cursor]!;
    if ("{[(".includes(char)) {
      depth += 1;
    } else if ("}])".includes(char)) {
      depth -= 1;
    } else if (char === "," && depth === 1) {
      atKey = true;
    }
  }
  return keys;
}

function repositoryPluginIds(file: string, source: string): string[] {
  if (!REPOSITORY_PLUGINS.test(source)) {
    return [];
  }
  const ids = new Set<string>();
  for (const { 1: key, 2: list, index } of source.matchAll(SELECTED)) {
    if (key !== "allow" || insidePluginsObject(source, index)) {
      for (const { 1: id } of list!.matchAll(QUOTED_ID)) {
        ids.add(id!);
      }
    }
  }
  for (const { 0: text, index } of source.matchAll(ENTRIES)) {
    if (insidePluginsObject(source, index)) {
      for (const id of entryKeys(source, index + text.length)) {
        ids.add(id);
      }
    }
  }
  const synthetic = (id: string) =>
    source.includes("openclaw.plugin.json") &&
    new RegExp(`(?:\\bid|"id")\\s*:\\s*"${id}"`, "u").test(source);
  return [...ids].filter((id) => !synthetic(id) && !ABSENT_BY_DESIGN.get(file)?.includes(id));
}

function findPluginLoads(file: string, source: string, exists: (id: string) => boolean) {
  const missing: string[] = [];
  const unnamed: string[] = [];
  for (const { 0: text, 1: id } of [LOADED, ...PLUGIN_PATHS].flatMap((pattern) => [
    ...source.matchAll(pattern),
  ])) {
    if (!id) {
      unnamed.push(`${file}: ${text}`);
    } else if (!exists(id)) {
      missing.push(`${file}: ${id}`);
    }
  }
  for (const { index } of source.matchAll(FACADE_CALL)) {
    const end = source.indexOf("})", source.indexOf("artifactBasename", index));
    if (!NAMED.test(source.slice(index, end))) {
      unnamed.push(`${file}: ${source.slice(index, index + 80)}`);
    }
  }
  for (const id of repositoryPluginIds(file, source)) {
    if (!exists(id)) {
      missing.push(`${file}: ${id}`);
    }
  }
  return { missing, unnamed };
}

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
  const exists = (id: string) => fs.existsSync(path.join(repoRoot, "extensions", id));
  const found = files.map((file) =>
    findPluginLoads(file, fs.readFileSync(path.join(repoRoot, file), "utf8"), exists),
  );
  expect(files.length).toBeGreaterThan(1_000);
  expect(found.flatMap(({ missing }) => missing)).toEqual([]);
  expect(found.flatMap(({ unnamed }) => unnamed)).toEqual([]);
});

it("flags a removed plugin selected or configured against this repository's plugins", () => {
  const repositoryPlugins = `path.resolve(${JSON.stringify("extensions")})`;
  const source = `
vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", ${repositoryPlugins});
const tools = { allow: ["exec"] };
loadOpenClawPlugins({
  onlyPluginIds: ["removed-selected"],
  config: {
    agents: { entries: { main: {} } },
    plugins: {
      allow: ["kept", "removed-allowed"],
      entries: { "removed-entry": { enabled: true } },
    },
  },
});`;
  const exists = (id: string) => id === "kept";
  expect(findPluginLoads("fixture.test.ts", source, exists)).toEqual({
    missing: [
      "fixture.test.ts: removed-selected",
      "fixture.test.ts: removed-allowed",
      "fixture.test.ts: removed-entry",
    ],
    unnamed: [],
  });
  const elsewhere = source.replace(repositoryPlugins, "fixtureRoot");
  expect(findPluginLoads("fixture.test.ts", elsewhere, exists).missing).toEqual([]);
});
