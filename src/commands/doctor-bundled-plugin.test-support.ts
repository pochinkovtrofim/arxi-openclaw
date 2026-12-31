import path from "node:path";
import { writeCliPluginFixture } from "../cli/cli-fixtures.test-support.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";

type FixtureManifest = { id: string } & Record<string, unknown>;

export async function writeDoctorPlugin(home: string, manifest: FixtureManifest) {
  const root = path.join(home, "bundled");
  await writeCliPluginFixture(
    path.join(root, manifest.id),
    `fixture-${manifest.id}`,
    manifest,
    `export default { id: ${JSON.stringify(manifest.id)}, register() {} };`,
  );
  return { OPENCLAW_BUNDLED_PLUGINS_DIR: root, OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1" };
}

export function doctorHomeWithPlugin(manifest: FixtureManifest) {
  return (run: (home: string) => Promise<void>) =>
    withDoctorConfigPreflightHome(async (home) =>
      withEnvAsync(await writeDoctorPlugin(home, manifest), () => run(home)),
    );
}
