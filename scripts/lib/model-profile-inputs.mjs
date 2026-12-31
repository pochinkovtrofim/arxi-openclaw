import { readFileSync } from "node:fs";

// OpenClaw publishes host-wide bindings even for plugins absent from a trimmed checkout.
// The update tool copies only the generator's data inputs from the same release tree.
const root = new URL("../../", import.meta.url);
const inputs = JSON.parse(
  readFileSync(new URL("./model-profile-inputs.json", import.meta.url), "utf8"),
);
export const omittedManifests = Object.keys(inputs).filter((file) =>
  file.endsWith("/openclaw.plugin.json"),
);

/** @param {string} path */
export function isOmittedProfileOutput(path) {
  const match = /^(extensions\/[^/]+)\//.exec(path);
  return Boolean(match && Object.hasOwn(inputs, match[1] + "/openclaw.plugin.json"));
}

/** @param {URL} url @returns {string} */
export function readProfileFile(url) {
  try {
    return readFileSync(url, "utf8");
  } catch (error) {
    const key = url.href.startsWith(root.href) ? url.href.slice(root.href.length) : "";
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT" &&
      Object.hasOwn(inputs, key)
    ) {
      return inputs[key];
    }
    throw error;
  }
}
