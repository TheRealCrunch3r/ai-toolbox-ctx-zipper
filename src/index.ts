import { type PluginContext } from "@lmstudio/sdk";
import { configSchematics } from "./config";
import { handlePredictionLoop } from "./predictionLoopHandler";

/**
 * Ctx-Zipper entry point. We do not provide tools; our only job is to take over the
 * generation loop, so that history can be compacted right before each model call while
 * the UI keeps showing every message of the conversation.
 */
export async function main(context: PluginContext) {
  context.withConfigSchematics(configSchematics);
  context.withPredictionLoopHandler(handlePredictionLoop);
}
