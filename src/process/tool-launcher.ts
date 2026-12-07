import path from "node:path";

/** A host may start every native tool process through its own privilege-dropping launcher. */
export function prepareToolLauncher(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
  const launcher = env.OPENCLAW_TOOL_LAUNCHER?.trim();
  if (
    process.platform !== "linux" ||
    !launcher ||
    !path.isAbsolute(launcher) ||
    command === launcher
  ) {
    return { command, args };
  }
  return { command: launcher, args: ["--", command, ...args] };
}
