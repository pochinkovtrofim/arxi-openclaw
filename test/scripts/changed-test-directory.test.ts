import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveChangedTestTargetPlan } from "../../scripts/test-projects.test-support.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps literal tooling references separate when matching many paths at once", () => {
  const cwd = tempDirs.make("change-references-");
  fs.mkdirSync(path.join(cwd, "scripts"));
  fs.mkdirSync(path.join(cwd, "src"));
  const inputs = Array.from({ length: 70 }, (_, index) => `scripts/fixture-${index}.mjs`);
  for (const input of inputs) {
    fs.writeFileSync(path.join(cwd, input), "");
  }
  const source = '"scripts/fixture-1.mjs"; "scripts/fixture-17.mjs"; "scripts/fixture-7.mjs.bak"';
  fs.writeFileSync(path.join(cwd, "src/consumer.test.ts"), source);
  fs.writeFileSync(path.join(cwd, "src/consumer.live.test.ts"), source);
  const references = new Map<string, string[]>();
  resolveChangedTestTargetPlan(inputs, {
    cwd,
    boundedOwners: true,
    aggressive: { maxDirectoryTests: 2, maxDirectImporters: 20 },
    onSelection({ rule, input, targets }) {
      if (rule === "explicit-owner" && targets.length) {
        references.set(input, targets);
      }
    },
  });
  expect([...references]).toEqual([
    ["scripts/fixture-1.mjs", ["src/consumer.test.ts"]],
    ["scripts/fixture-17.mjs", ["src/consumer.test.ts"]],
  ]);
});

it("keeps neighboring test selection scoped to each inventory, directory and family", () => {
  for (const neighbor of ["first", "second"]) {
    const cwd = tempDirs.make("change-owners-");
    const inputs = ["src/small/task.ts", "src/busy/task.ts", "src/busy/other.ts"];
    const files = [
      ...inputs,
      "src/small/task.test.ts",
      "src/small/task.live.test.ts",
      `src/small/${neighbor}.test.ts`,
      "src/busy/task.test.ts",
      "src/busy/task-retry.test.ts",
      "src/busy/other.test.ts",
    ];
    for (const file of files) {
      const absolute = path.join(cwd, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, "");
    }
    const picked = new Map<string, string[]>();
    resolveChangedTestTargetPlan(inputs, {
      cwd,
      boundedOwners: true,
      aggressive: { maxDirectoryTests: 2, maxDirectImporters: 20 },
      onSelection({ rule, input, targets }) {
        if (rule === "conventional-owner") {
          picked.set(input, targets.toSorted());
        }
      },
    });
    expect(picked.get("src/small/task.ts")).toEqual([
      `src/small/${neighbor}.test.ts`,
      "src/small/task.test.ts",
    ]);
    expect(picked.get("src/busy/task.ts")).toEqual([
      "src/busy/task-retry.test.ts",
      "src/busy/task.test.ts",
    ]);
    expect(picked.get("src/busy/other.ts")).toEqual(["src/busy/other.test.ts"]);
  }
});
