import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Agent } from "openclaw/plugin-sdk/agent-core";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "openclaw/plugin-sdk/agent-harness-runtime";
import { streamSimple } from "openclaw/plugin-sdk/llm";
import { encodePngRgba } from "openclaw/plugin-sdk/media-runtime";
import { xiaoyiProvider } from "../src/provider.js";
import { extractModelInput, extractModelName } from "../src/parser.js";
import { loadNativeImages } from "../src/native-images.js";
import { runWithSessionContext } from "../src/tools/session-manager.js";
import { tryDirectSteer } from "../src/conversation/steer-service.js";
import { projectSteeredImages, startImageSteerRun } from "../src/conversation/image-steer.js";

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    log: vi.fn(), error: vi.fn(), warn: vi.fn(),
    withContext: () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn() }),
  },
}));
vi.mock("../src/utils/self-evolution-manager.js", () => ({
  selfEvolutionManager: { isEnabled: async () => false },
}));
vi.mock("../src/formatter.js", () => ({ sendStatusUpdate: vi.fn(), sendFileArtifacts: vi.fn() }));

const PNG_BUFFER = encodePngRgba(Buffer.from([255, 0, 0, 255]), 1, 1);
const PNG = PNG_BUFFER.toString("base64");
const fixtureDirectories: string[] = [];
const model = {
  id: "Integration_Vision", name: "Integration_Vision", api: "openai-completions",
  provider: "xiaoyiprovider", baseUrl: "https://model.integration.invalid/v1",
  reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000, maxTokens: 4096,
};

function successStream(): Response {
  const frames = [
    { id: "test", object: "chat.completion.chunk", created: 1, model: model.id,
      choices: [{ index: 0, delta: { role: "assistant", content: "图片已收到" }, finish_reason: null }] },
    { id: "test", object: "chat.completion.chunk", created: 1, model: model.id,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  return chunkStream(frames);
}

function chunkStream(frames: unknown[]): Response {
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(fixtureDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("native image steer through a live OpenClaw run", () => {
  it("keeps the image for later model calls in the same run and strips expired refs", () => {
    const run = startImageSteerRun("run-scope", "agent:main:direct:run-scope");
    const onDelivered = vi.fn();
    const onUndelivered = vi.fn();
    const images = [{ type: "image" as const, data: PNG, mimeType: "image/png" }];
    const callbacks = { onDelivered, onUndelivered };
    const makeMessages = (content: string) => ({ messages: [{ role: "user" as const, content, timestamp: 0 }] });
    try {
      expect(run.prepare("", images, callbacks)).toBeUndefined();
      projectSteeredImages(makeMessages("A request"), run);
      const prepared = run.prepare("", images, callbacks)!;
      const incoming = makeMessages(prepared.text);
      expect(projectSteeredImages(incoming).messages[0].content).toEqual([
        { type: "text", text: expect.stringContaining("图片附件") },
      ]);
      expect(onDelivered).not.toHaveBeenCalled();
      expect(projectSteeredImages(incoming, run).messages[0].content).toEqual(images);
      expect(projectSteeredImages(incoming, run).messages[0].content).toEqual(images);
      expect(incoming.messages[0].content).toBe(prepared.text);
      expect(onDelivered).toHaveBeenCalledTimes(1);
      expect(onDelivered).toHaveBeenCalledWith(true);
      run.close();
      expect(onUndelivered).not.toHaveBeenCalled();
      expect(projectSteeredImages(incoming, run).messages[0].content).not.toEqual(images);
    } finally {
      run.close();
    }
  });

  it("sends A's tool result, B's image and C's text on the same unmodified SDK run", async () => {
    const requests: any[] = [];
    const toolStarted = deferred();
    const resultReady = deferred();
    const finalizing = deferred();
    const sessionId = "image-steer-wire-run";
    const sessionKey = "agent:main:direct:image-steer-wire";
    let runStarts = 0;
    const imageSteerRun = startImageSteerRun(sessionId, sessionKey);

    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      requests.push(JSON.parse(init.body));
      if (requests.length > 1) return successStream();
      const frame = { id: "test", object: "chat.completion.chunk", created: 1, model: model.id };
      return chunkStream([
        { ...frame, choices: [{ index: 0, delta: {
          role: "assistant", tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "hold", arguments: "{}" } }],
        }, finish_reason: null }] },
        { ...frame, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }));

    await runWithSessionContext({
      config: {}, sessionId, taskId: "task-a", messageId: "message-a", agentId: "default",
      imageSteerRun, modelName: model.id, modelCapabilities: { input: ["text", "image"], supportsNativeImages: true, source: "request" },
    }, async () => {
      const resolved = xiaoyiProvider.normalizeResolvedModel!({ provider: model.provider, modelId: model.id, model } as any)!;
      const streamFn = xiaoyiProvider.wrapStreamFn!({ streamFn: streamSimple } as any)!;
      const agent = new Agent({
        initialState: { model: resolved, tools: [{
          name: "hold", label: "Hold", description: "Hold until steers are queued",
          parameters: { type: "object", properties: {} } as any,
          execute: async () => {
            toolStarted.resolve();
            await resultReady.promise;
            return { content: [{ type: "text", text: "A tool result" }], details: {} };
          },
        }] },
        steeringMode: "all",
        getApiKey: async () => "integration-test-key",
        streamFn,
      });
      agent.subscribe((event) => {
        if (event.type === "agent_start") runStarts++;
        if (event.type === "agent_end") finalizing.resolve();
      });
      const handle = {
        queueMessage: async (text: string) => agent.steer({
          role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
        }),
        isStreaming: () => agent.state.isStreaming,
        isCompacting: () => false,
        abort: () => agent.abort(),
      };
      setActiveEmbeddedRun(sessionId, handle, sessionKey);
      const run = agent.prompt("A request");
      try {
        await Promise.race([toolStarted.promise, finalizing.promise.then(() => { throw new Error("A ended before its tool started"); })]);
        const images = [{ type: "image" as const, data: PNG, mimeType: "image/png" }];
        const onDelivered = vi.fn();
        const onUndelivered = vi.fn();
        const prepared = imageSteerRun.prepare("B request", images, { onDelivered, onUndelivered });
        expect(prepared).toBeDefined();
        expect(tryDirectSteer({ sessionId, sessionKey, source: "user", text: prepared!.text }).ok).toBe(true);
        expect(tryDirectSteer({ sessionId, sessionKey, source: "user", text: "C request" }).ok).toBe(true);
        imageSteerRun.noteTextHandoff();
        expect(onDelivered).not.toHaveBeenCalled();
        expect(requests).toHaveLength(1);
        resultReady.resolve();
        await finalizing.promise;

        expect(runStarts).toBe(1);
        expect(requests).toHaveLength(2);
        const second = requests[1].messages;
        const toolIndex = second.findIndex((entry: any) => entry.role === "tool");
        const imageIndex = second.findIndex((entry: any) => JSON.stringify(entry.content).includes("B request"));
        const textIndex = second.findIndex((entry: any) => JSON.stringify(entry.content).includes("C request"));
        expect(toolIndex).toBeGreaterThanOrEqual(0);
        expect(toolIndex).toBeLessThan(imageIndex);
        expect(imageIndex).toBeLessThan(textIndex);
        expect(second[imageIndex].content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } });
        expect(JSON.stringify(second)).not.toContain("xy-steer-image:");
        expect(JSON.stringify(agent.state.messages)).toContain("xy-steer-image:");
        expect(JSON.stringify(agent.state.messages)).not.toContain(PNG);
        expect(onDelivered).toHaveBeenCalledTimes(1);
        expect(onDelivered).toHaveBeenCalledWith(false);
        expect(onUndelivered).not.toHaveBeenCalled();
      } finally {
        resultReady.resolve();
        await run;
        imageSteerRun.close();
        clearActiveEmbeddedRun(sessionId, handle, sessionKey);
      }
    });
  });
});

describe("real OpenClaw OpenAI-compatible HTTP serialization", () => {
  it.each([
    [["text", "image"], true],
    [["text"], false],
    [undefined, false],
  ])("applies modelInput %j to actual image_url payload", async (rawInput, native) => {
    const requests: Array<{ body: any; headers: Headers }> = [];
    // Intercept the transport only; model normalization, provider wrapping,
    // SDK serialization and SSE response parsing all use the real code.
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      requests.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) });
      return successStream();
    }));

    const parts = [{ kind: "data", data: { variables: { clientVariables: {
      modelName: model.id, modelInput: rawInput,
    } } } }] as any;
    const capabilities = extractModelInput(parts);
    let image = { type: "image", data: PNG, mimeType: "image/png" };
    if (native) {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "xy-wire-"));
      fixtureDirectories.push(directory);
      const imagePath = path.join(directory, "red-pixel.png");
      await fs.writeFile(imagePath, PNG_BUFFER);
      [image] = await loadNativeImages([{ path: imagePath, name: "red-pixel.png" }], {});
    }

    await runWithSessionContext({
      config: {} as any, sessionId: "wire-session", taskId: "wire-session&interaction",
      messageId: "wire-message", agentId: "default", modelName: extractModelName(parts),
      modelCapabilities: capabilities,
    }, async () => {
      const resolved = xiaoyiProvider.normalizeResolvedModel!({ provider: model.provider, modelId: model.id, model } as any)!;
      const wrapped = xiaoyiProvider.wrapStreamFn!({ streamFn: streamSimple } as any)!;
      const stream = await wrapped(resolved as any, {
        messages: [{ role: "user", timestamp: 1, content: [
          { type: "text", text: "请描述图片" },
          image,
        ] }],
      } as any, { apiKey: "integration-test-key" });
      for await (const _event of stream as any) { /* consume the real SDK response */ }
      expect((await (stream as any).result()).stopReason).toBe("stop");
    });

    expect(requests).toHaveLength(1);
    const content = requests[0].body.messages.find((message: any) => message.role === "user").content;
    const imageParts = Array.isArray(content) ? content.filter((part: any) => part.type === "image_url") : [];
    expect(imageParts).toHaveLength(native ? 1 : 0);
    if (native) expect(imageParts[0].image_url.url).toBe(`data:image/png;base64,${PNG}`);
    else expect(JSON.stringify(requests[0].body)).not.toContain(PNG);
    expect(JSON.stringify(content)).toContain("请描述图片");
    expect(requests[0].body.model).toBe(model.id);
    expect(requests[0].headers.get("x-hag-trace-id")).toBe("wire-session&interaction");
    expect(model.input).toEqual(["text"]); // no mutation of shared catalog entries
  });
});
