/** A host whose agents can write the state database may refuse paired-device and bootstrap credentials. */
export function acceptsPairedDeviceCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAW_GATEWAY_DEVICE_AUTH !== "0";
}
