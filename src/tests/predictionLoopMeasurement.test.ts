import { afterEach, describe, expect, it, vi } from "vitest";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handlePredictionLoop } from "../predictionLoopHandler";
import { buildToolDefinitions } from "../schemaAccounting";
import type { ChatMessagePort, LoopHandlerControllerPort, ToolPort } from "../sdkPort";

// Keep the handler's fire-and-forget update check out of these deterministic tests.
vi.mock("../updateChecker", () => ({
  LOCAL_VERSION: "v0.2.0",
  claimAnnouncement: async () => false,
  getUpdateStatus: async () => null,
}));

type TemplateOptions = {
  toolDefinitions?: Array<{ function: { name: string } }>;
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fsSync.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeMessage(text: string): ChatMessagePort {
  return {
    role: "user",
    content: text,
    getRole: () => "user",
    getText: () => text,
    getToolCallRequests: () => [],
    getToolCallResults: () => [],
  } as ChatMessagePort;
}

function makeWorld(failTemplate = false) {
  const vaultPath = fsSync.mkdtempSync(path.join(os.tmpdir(), "ctxzipper-measurement-"));
  tempDirs.push(vaultPath);
  const templateOptions: Array<TemplateOptions | undefined> = [];
  const captured: { offeredTools?: ToolPort[] } = {};
  const sessionTool: ToolPort = {
    name: "session_tool",
    description: "A session tool",
    parametersJsonSchema: { type: "object", properties: {} },
    implementation: async () => "session result",
  };
  const source = {
    applyPromptTemplate: async (_chat: unknown, options?: TemplateOptions) => {
      templateOptions.push(options);
      if (failTemplate) throw new Error("engine unavailable");
      return "rendered conversation";
    },
    countTokens: async () => 10,
    getContextLength: async () => 100_000,
    act: async (_chat: unknown, tools: unknown) => {
      captured.offeredTools = tools as ToolPort[];
    },
    respond: async function* () {
      // The tool-bearing path uses act(); this keeps the fake source complete.
    },
  };
  const configValues: Record<string, unknown> = {
    triggerPercent: 0.6,
    keepRecentTokens: 6000,
    vaultPath,
    showStatus: false,
    showStats: false,
    maxToolResultTokens: 4000,
    stagedCompaction: false,
  };
  const configReader = { get: (key: string): unknown => configValues[key] };
  const controller = new AbortController();
  const contentBlock = () => ({
    appendText: () => undefined,
    appendToolRequest: () => undefined,
    appendToolResult: () => undefined,
    replaceText: () => undefined,
    setStyle: () => undefined,
  });
  const ctl = {
    abortSignal: controller.signal,
    pullHistory: async () => ({ getMessagesArray: () => [fakeMessage("hello")] }),
    tokenSource: async () => source,
    startToolUseSession: async () => ({
      tools: [sessionTool],
      [Symbol.dispose]: () => undefined,
    }),
    debug: () => undefined,
    createStatus: () => ({
      setText: () => undefined,
      setState: () => undefined,
      remove: () => undefined,
    }),
    createToolStatus: () => ({
      setCustomStatusText: () => undefined,
      addWarning: () => undefined,
      appendArgumentFragment: () => undefined,
      setStatus: () => undefined,
    }),
    createContentBlock: contentBlock,
    getPluginConfig: () => configReader,
    getGlobalPluginConfig: () => configReader,
  } as unknown as LoopHandlerControllerPort;
  return { ctl, templateOptions, captured };
}

function expectFinalOfferMeasured(world: ReturnType<typeof makeWorld>): void {
  const expectedNames = ["session_tool", "zipper_recall", "get_context_usage"];
  expect(world.captured.offeredTools?.map(tool => tool.name)).toEqual(expectedNames);
  const expectedDefinitions = buildToolDefinitions(world.captured.offeredTools);
  expect(world.templateOptions.length).toBeGreaterThan(0);
  for (const options of world.templateOptions) {
    expect(options?.toolDefinitions).toEqual(expectedDefinitions);
  }
}

describe("prediction-loop tool measurement", () => {
  it("measures the final offered tools, including the local tools, on the normal path", async () => {
    const world = makeWorld();
    await handlePredictionLoop(world.ctl);

    expectFinalOfferMeasured(world);
    const usageTool = world.captured.offeredTools?.find(tool => tool.name === "get_context_usage");
    expect(usageTool).toBeDefined();
    const report = await usageTool?.implementation();
    expect(String(report)).toContain("prompt: 10 / 100000 tokens");
  });

  it("uses the same final definitions when toolBudget re-measures after degradation", async () => {
    const world = makeWorld(true);
    await handlePredictionLoop(world.ctl);

    // One failed preparation measurement and one fresh toolBudget measurement.
    expect(world.templateOptions).toHaveLength(2);
    expectFinalOfferMeasured(world);
  });
});
