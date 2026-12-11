import { type PluginContext } from "@lmstudio/sdk";
import { configSchematics } from "./config";
import { handlePredictionLoop } from "./predictionLoopHandler";

/**
 * Ctx-Zipper entry point. We do not provide tools; our only job is to take over the
 * generation loop, so that history can be compacted right before each model call while
 * the UI keeps showing every message of the conversation.
 */
export async function main(context: PluginContext) {
  // GLOBAL scope (ai_toolbox Option-A pattern, applied 11.12): one settings value app-wide — toggles and
  // sliders persist across chats AND restarts instead of per-chat copies. Note: values users saved under the
  // old per-chat registration do NOT migrate; after this switch every field starts from its config.ts default
  // until touched again. The handler reads via ctl.getGlobalPluginConfig (see sdkPort).
  context.withGlobalConfigSchematics(configSchematics);
  context.withPredictionLoopHandler(handlePredictionLoop);
}
