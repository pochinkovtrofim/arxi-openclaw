import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import {
  GitAttributeFilesUnverifiedError,
  resolveGitGlobalAndSystemAttributeFiles,
} from "../infra/git-attribute-files.js";
import type { BufferedCommandResult } from "../process/exec.js";

function assertNoGitFilterAttributes(contents: Buffer): void {
  for (const line of contents.toString("latin1").split(/\r?\n/u)) {
    const fields = line.trimStart().split(/[\t ]+/u);
    if (!fields[0] || fields[0].startsWith("#")) {
      continue;
    }
    if (fields.slice(1).some((field) => /^(?:-|!)?filter(?:=|$)/u.test(field))) {
      throw new Error("GitHub publication workspace uses an unsupported Git clean filter.");
    }
  }
}

export async function readOptionalAttributeFile(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

export async function assertGitHubPublicationIndexHasNoFilters(
  cwd: string,
  indexFile: string,
  runPublicationCommand: (
    argv: string[],
    options: { cwd: string; env?: NodeJS.ProcessEnv; maxOutputBytes?: number },
  ) => Promise<Pick<BufferedCommandResult, "code" | "stdout" | "stderr" | "termination" | "error">>,
  maxOutputBytes: number,
): Promise<void> {
  // This private index just produced the accepted tree, including admission pruning.
  // Select attributes in Git instead of buffering every path in that tree.
  const listing = await runPublicationCommand(
    [
      "git",
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      "--cached",
      "--format=%(objectname)",
      "--",
      ":(top,icase,glob)**/.gitattributes",
    ],
    {
      cwd,
      env: { GIT_INDEX_FILE: indexFile, GIT_LITERAL_PATHSPECS: "0" },
      maxOutputBytes,
    },
  );
  if (listing.code !== 0) {
    throw new Error("GitHub publication workspace attributes could not be verified.");
  }
  const attributeObjects = new Set(
    listing.stdout.toString("utf8").trim().split("\n").filter(Boolean),
  );
  if (attributeObjects.size > 1024) {
    throw new Error("GitHub publication workspace has too many Git attribute files.");
  }
  for (const objectId of attributeObjects) {
    const blob = await runPublicationCommand(["git", "cat-file", "blob", objectId], { cwd });
    if (blob.code !== 0) {
      throw new Error("GitHub publication workspace attributes could not be verified.");
    }
    assertNoGitFilterAttributes(blob.stdout);
  }

  const infoPath = await runPublicationCommand(
    ["git", "rev-parse", "--git-path", "info/attributes"],
    {
      cwd,
    },
  );
  if (infoPath.code !== 0) {
    throw new Error("GitHub publication workspace attributes could not be verified.");
  }
  let attributeFiles: string[];
  try {
    attributeFiles = await resolveGitGlobalAndSystemAttributeFiles(async (argv) => {
      const result = await runPublicationCommand(argv, { cwd });
      return {
        code:
          result.termination === "exit" &&
          !result.error &&
          !(result.code === 1 && result.stderr.length > 0)
            ? result.code
            : null,
        stdout: result.stdout,
      };
    });
  } catch (error) {
    if (error instanceof GitAttributeFilesUnverifiedError) {
      throw new Error("GitHub publication workspace attributes could not be verified.", {
        cause: error,
      });
    }
    throw error;
  }
  const paths = [
    path.resolve(cwd, infoPath.stdout.toString("utf8").trim()),
    ...attributeFiles.map((file) => path.resolve(cwd, file)),
  ];
  for (const file of paths) {
    const contents = await readOptionalAttributeFile(file);
    if (contents) {
      assertNoGitFilterAttributes(contents);
    }
  }
}
