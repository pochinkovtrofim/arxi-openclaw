import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const HELPER_IMPORT =
  /^(?:import|export)\b[^;]*?\bfrom\s+["'](\.{1,2}\/[^"']*\.test-(?:support|helpers|utils|harness)(?:\.js)?)["'];/gmu;

function* testFiles(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* testFiles(file);
    } else if (/\.test\.tsx?$/u.test(entry.name)) {
      yield file;
    }
  }
}

describe("test helper imports", () => {
  it("every test's helper module exists, so an upstream bump cannot bring back a test whose helper was dropped", () => {
    const missing: string[] = [];
    for (const top of ["src", "extensions", "packages", "test"]) {
      const directory = path.join(ROOT, top);
      if (!existsSync(directory)) {
        continue;
      }
      for (const file of testFiles(directory)) {
        for (const match of readFileSync(file, "utf8").matchAll(HELPER_IMPORT)) {
          const specifier = match[1];
          if (!specifier) {
            throw new Error("Missing helper import in " + file);
          }
          const target = path.resolve(path.dirname(file), specifier.replace(/\.js$/u, ""));
          if (![".ts", ".tsx", ".js", ".mjs"].some((extension) => existsSync(target + extension))) {
            missing.push(`${path.relative(ROOT, file)} -> ${specifier}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
