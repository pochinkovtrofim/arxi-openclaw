// Exercises packaged launcher version provenance without loading the runtime.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { stageLauncherFixture } from "./helpers/openclaw-launcher-fixture.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const roots = useAutoCleanupTempDirTracker(afterEach);
it.each(["checkout", "complete", "fail"] as const)(
  "reports build provenance without loading runtime: %s",
  async (mode) => {
    const fixtureRoot = roots.make("openclaw-launcher-version-");
    const write = (name: string, value: string) =>
      fs.writeFile(path.join(fixtureRoot, name), value);
    await stageLauncherFixture(fixtureRoot);
    await write("package.json", JSON.stringify({ name: "openclaw", version: "1.2.3-test" }));
    await write(
      "dist/entry.js",
      "throw new Error('version fast path must not load the runtime entry');\n",
    );
    if (mode !== "checkout") {
      await write(".openclaw-lifecycle-pending", "pending\n");
      await fs.mkdir(path.join(fixtureRoot, "dist", "infra"), { recursive: true });
      await write(
        "dist/infra/package-lifecycle.js",
        mode === "fail"
          ? 'export async function completePendingPackageLifecycle() { throw new Error("fixture postinstall failed"); }\n'
          : 'import fs from "node:fs/promises"; export async function completePendingPackageLifecycle({ packageRoot }) { await fs.rm(new URL(".openclaw-lifecycle-pending", `file://${packageRoot}/`)); }\n',
      );
    }

    await write(
      "dist/build-info.json",
      JSON.stringify({ version: "2026.8.1", commit: "1234567890abcdef1234567890abcdef12345678" }),
    );
    if (mode === "checkout") {
      await fs.mkdir(path.join(fixtureRoot, ".git"));
      await write(".git/HEAD", "abcdef0123456789abcdef0123456789abcdef01\n");
    }

    const result = spawnSync(
      process.execPath,
      [path.join(fixtureRoot, "openclaw.mjs"), "--version"],
      {
        cwd: fixtureRoot,
        env: {
          ...process.env,
          GIT_COMMIT: undefined,
          GIT_SHA: undefined,
          OPENCLAW_CONTAINER: undefined,
        },
        encoding: "utf8",
      },
    );
    const failed = mode === "fail";
    expect(result).toMatchObject({
      status: failed ? 1 : 0,
      stdout: failed ? "" : "OpenClaw 2026.8.1 (1234567)\n",
    });
    const marker = path.join(fixtureRoot, ".openclaw-lifecycle-pending");
    if (failed) {
      expect(result.stderr).toContain("package lifecycle is incomplete");
      expect(result.stderr).toContain("fixture postinstall failed");
      await expect(fs.readFile(marker, "utf8")).resolves.toBe("pending\n");
    } else if (mode === "complete") {
      await expect(fs.access(marker)).rejects.toHaveProperty("code", "ENOENT");
    } else {
      expect(result.stderr).toBe("");
    }
  },
);

it.each([
  { flag: "--version", nodeVersion: "24.22.1", warningKind: "none" },
  { flag: "-V", nodeVersion: "24.21.0", warningKind: "security" },
  { flag: "-v", nodeVersion: "22.23.5", warningKind: "unsupported-diagnostic" },
] as const)(
  "serves $flag early on Node $nodeVersion without loading node-runtime-recovery, node:sqlite, or spawnSync",
  async ({ flag, nodeVersion, warningKind }) => {
    const fixtureRoot = roots.make("openclaw-launcher-version-early-");
    const write = (name: string, value: string) =>
      fs.writeFile(path.join(fixtureRoot, name), value);
    await stageLauncherFixture(fixtureRoot);
    await write("package.json", JSON.stringify({ name: "openclaw", version: "1.2.3-test" }));
    await write(
      "dist/build-info.json",
      JSON.stringify({ version: "2026.8.1", commit: "1234567890abcdef1234567890abcdef12345678" }),
    );
    await write(
      "dist/entry.js",
      "throw new Error('early version fast path must not load dist/entry.js');\n",
    );
    await write(
      "node-runtime-recovery.mjs",
      "throw new Error('early version fast path must not load node-runtime-recovery.mjs');\n",
    );
    await write(
      "node-sqlite.mjs",
      "throw new Error('early version fast path must not load node-sqlite.mjs');\n",
    );
    const preloadPath = path.join(fixtureRoot, "guard-preload.mjs");
    await fs.writeFile(
      preloadPath,
      [
        'import childProcess from "node:child_process";',
        'import { syncBuiltinESMExports } from "node:module";',
        `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(nodeVersion)} });`,
        "const realGetBuiltinModule = process.getBuiltinModule?.bind(process);",
        "process.getBuiltinModule = (id) => {",
        '  if (id === "node:sqlite" || id === "sqlite") {',
        '    throw new Error("early version fast path must not access node:sqlite");',
        "  }",
        "  return realGetBuiltinModule?.(id);",
        "};",
        "childProcess.spawnSync = () => {",
        '  throw new Error("early version fast path must not invoke spawnSync");',
        "};",
        "syncBuiltinESMExports();",
      ].join("\n"),
    );

    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preloadPath).href, path.join(fixtureRoot, "openclaw.mjs"), flag],
      {
        cwd: fixtureRoot,
        env: {
          ...process.env,
          GIT_COMMIT: undefined,
          GIT_SHA: undefined,
          OPENCLAW_CONTAINER: undefined,
        },
        encoding: "utf8",
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("OpenClaw 2026.8.1 (1234567)\n");
    if (warningKind === "none") {
      expect(result.stderr).toBe("");
    } else if (warningKind === "security") {
      expect(result.stderr).toContain("SECURITY WARNING");
      expect(result.stderr).toContain("24.22.1+");
    } else {
      expect(result.stderr).toBe(
        `Running on an unsupported Node (${nodeVersion}); diagnostics may show truncated text\n`,
      );
    }
  },
);

it.each(["legacy-node", "bun-without-sqlite"] as const)(
  "falls through to full admission on --version for %s",
  async (runtimeKind) => {
    const fixtureRoot = roots.make("openclaw-launcher-version-reject-");
    const write = (name: string, value: string) =>
      fs.writeFile(path.join(fixtureRoot, name), value);
    await stageLauncherFixture(fixtureRoot);
    await write("package.json", JSON.stringify({ name: "openclaw", version: "1.2.3-test" }));
    await write(
      "dist/entry.js",
      "throw new Error('unsupported runtime must not load dist/entry.js');\n",
    );
    const preloadPath = path.join(fixtureRoot, "runtime-preload.mjs");
    const preloadLines =
      runtimeKind === "legacy-node"
        ? [
            'import fs from "node:fs";',
            'import path from "node:path";',
            'Object.defineProperty(process.versions, "node", { value: "20.0.0" });',
            "const realGetBuiltinModule = process.getBuiltinModule?.bind(process);",
            "process.getBuiltinModule = (id) =>",
            '  id === "node:sqlite" || id === "sqlite" ? undefined : realGetBuiltinModule?.(id);',
            "const realRealpathSync = fs.realpathSync;",
            "fs.realpathSync = (filename, ...options) => {",
            "  const file = String(filename);",
            '  if (path.basename(file) === "node" && file !== process.execPath) {',
            '    throw Object.assign(new Error("runtime absent"), { code: "ENOENT" });',
            "  }",
            "  return realRealpathSync(filename, ...options);",
            "};",
          ]
        : [
            'Object.defineProperty(process.versions, "bun", { value: "1.3.14" });',
            'Object.defineProperty(process.versions, "node", { value: "24.22.1" });',
            "const realGetBuiltinModule = process.getBuiltinModule?.bind(process);",
            "process.getBuiltinModule = (id) =>",
            '  id === "node:sqlite" || id === "sqlite" ? undefined : realGetBuiltinModule?.(id);',
          ];
    await fs.writeFile(preloadPath, preloadLines.join("\n"));

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(preloadPath).href,
        path.join(fixtureRoot, "openclaw.mjs"),
        "--version",
      ],
      {
        cwd: fixtureRoot,
        env: {
          ...process.env,
          CI: "1",
          HOME: fixtureRoot,
          OPENCLAW_HOME: fixtureRoot,
          OPENCLAW_CONTAINER: undefined,
        },
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    if (runtimeKind === "legacy-node") {
      expect(result.stderr).toContain("openclaw: Node 20.0.0:");
      expect(result.stderr).toContain("nvm install 26");
    } else {
      expect(result.stderr).toContain(
        "this Bun runtime is unsupported because it does not provide node:sqlite",
      );
    }
  },
);

it("falls through to full admission on --version when OPENCLAW_CONTAINER or install guard is present", async () => {
  const fixtureRoot = roots.make("openclaw-launcher-version-fallthrough-");
  const write = (name: string, value: string) => fs.writeFile(path.join(fixtureRoot, name), value);
  await stageLauncherFixture(fixtureRoot);
  await write("package.json", JSON.stringify({ name: "openclaw", version: "1.2.3-test" }));
  await write("dist/entry.js", 'process.stdout.write("container-entry\\n");\n');
  const preloadPath = path.join(fixtureRoot, "supported-node.mjs");
  await fs.writeFile(
    preloadPath,
    'Object.defineProperty(process.versions, "node", { value: "24.22.1" });\n',
  );

  const containerResult = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(preloadPath).href,
      path.join(fixtureRoot, "openclaw.mjs"),
      "--version",
    ],
    {
      cwd: fixtureRoot,
      env: { ...process.env, OPENCLAW_CONTAINER: "demo" },
      encoding: "utf8",
    },
  );
  expect(containerResult.status, containerResult.stderr).toBe(0);
  expect(containerResult.stdout).toBe("container-entry\n");

  await write("dist/openclaw-install-guard", "pending\n");
  await write(
    "node-runtime-recovery.mjs",
    'throw new Error("full admission loaded for install guard");\n',
  );
  const guardResult = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(preloadPath).href,
      path.join(fixtureRoot, "openclaw.mjs"),
      "--version",
    ],
    {
      cwd: fixtureRoot,
      env: { ...process.env, OPENCLAW_CONTAINER: undefined },
      encoding: "utf8",
    },
  );
  expect(guardResult.status).not.toBe(0);
  expect(guardResult.stderr).toContain("full admission loaded for install guard");
});
