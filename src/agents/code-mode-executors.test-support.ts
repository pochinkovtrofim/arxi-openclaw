import { listBundledPluginMetadata } from "../plugins/bundled-plugin-metadata.js";

export const hasQuickJsExecutor = listBundledPluginMetadata({ includeChannelConfigs: false }).some(
  ({ manifest }) => manifest.id === "code-mode-quickjs",
);
export const shippedCodeModeExecutors = (["node", "quickjs"] as const).filter(
  (executor) => executor === "node" || hasQuickJsExecutor,
);
