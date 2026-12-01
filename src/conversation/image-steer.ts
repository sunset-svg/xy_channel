import { randomUUID } from "node:crypto";
import type { Context } from "openclaw/plugin-sdk/llm";
import type { NativeImageContent } from "../native-images.js";

const IMAGE_REFERENCE = /(?:^|\n)\[\[xy-steer-image:([0-9a-f-]{36})\]\](?=\n|$)/g;
// Limit encoded images retained across tool calls in one live dispatcher.
const MAX_RETAINED_IMAGE_CHARS = 32 * 1024 * 1024;

type PendingImage = {
  sequence: number;
  images: NativeImageContent[];
  delivered: boolean;
  onDelivered: (takeOver: boolean) => void;
  onUndelivered: () => void;
};

const activeRuns = new Map<string, ImageSteerRun>();

export class ImageSteerRun {
  private readonly pending = new Map<string, PendingImage>();
  private chars = 0;
  private sequence = 0;
  private lastHandoff = 0;
  private ready = false;
  private closed = false;

  constructor(readonly sessionId: string, readonly sessionKey: string) {}

  prepare(
    text: string,
    images: NativeImageContent[],
    callbacks: Pick<PendingImage, "onDelivered" | "onUndelivered">,
  ): { text: string; discard: () => void } | undefined {
    const chars = images.reduce((sum, image) => sum + image.data.length, 0);
    if (!this.ready || this.closed || activeRuns.get(this.sessionId) !== this ||
        !chars || this.chars + chars > MAX_RETAINED_IMAGE_CHARS) return undefined;
    const reference = randomUUID();
    this.chars += chars;
    this.pending.set(reference, {
      ...callbacks, sequence: ++this.sequence, images, delivered: false,
    });
    return {
      text: `${text}\n[[xy-steer-image:${reference}]]`,
      discard: () => {
        if (this.pending.delete(reference)) this.chars -= chars;
      },
    };
  }

  /** A later text steer already owns the output, even if an image has yet to arrive. */
  noteTextHandoff(): void {
    this.lastHandoff = this.sequence;
  }

  enable(): void {
    if (!this.closed) this.ready = true;
  }

  resolve(reference: string, received: Set<PendingImage>): NativeImageContent[] {
    if (activeRuns.get(this.sessionId) !== this) return [];
    const entry = this.pending.get(reference);
    if (!entry) return [];
    received.add(entry);
    return entry.images;
  }

  confirm(received: Set<PendingImage>): void {
    for (const entry of received) {
      if (entry.delivered) continue;
      entry.delivered = true;
      const takeOver = entry.sequence > this.lastHandoff;
      if (takeOver) this.lastHandoff = entry.sequence;
      entry.onDelivered(takeOver);
    }
  }

  close(): void {
    this.closed = true;
    if (activeRuns.get(this.sessionId) === this) activeRuns.delete(this.sessionId);
    const remaining = [...this.pending.values()];
    this.pending.clear();
    this.chars = 0;
    for (const entry of remaining) {
      if (!entry.delivered) entry.onUndelivered();
    }
  }
}

export function startImageSteerRun(sessionId: string, sessionKey: string): ImageSteerRun {
  const run = new ImageSteerRun(sessionId, sessionKey);
  activeRuns.set(sessionId, run);
  return run;
}

export function findImageSteerRun(sessionId: string, sessionKey: string | undefined): ImageSteerRun | undefined {
  const run = activeRuns.get(sessionId);
  return run?.sessionKey === sessionKey ? run : undefined;
}

/** Project only the model request. The OpenClaw transcript retains the text reference. */
export function projectSteeredImages(context: Context, run?: ImageSteerRun): Context {
  run?.enable();
  const received = new Set<PendingImage>();
  let changed = false;
  const messages = context.messages?.map((message) => {
    if (message.role !== "user" || !message.content) return message;
    const original = typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
    let foundReference = false;
    const content = original.flatMap((block) => {
      if (block.type !== "text" || !block.text?.includes("[[xy-steer-image:")) return [block];
      const images: NativeImageContent[] = [];
      let refsInBlock = false;
      const text = block.text.replace(IMAGE_REFERENCE, (_marker, reference: string) => {
        foundReference = true;
        refsInBlock = true;
        if (run) images.push(...run.resolve(reference, received));
        return "";
      });
      // An image-only turn from a finished run still needs a valid user message.
      if (refsInBlock && !text.trim() && images.length === 0) {
        return [{ ...block, text: "（此消息的图片附件不在当前模型请求中）" }];
      }
      return text ? [{ ...block, text }, ...images] : images;
    });
    if (!foundReference) return message;
    changed = true;
    return { ...message, content };
  });
  run?.confirm(received);
  return changed ? { ...context, messages } : context;
}
