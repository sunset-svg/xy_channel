import type { Context } from "openclaw/plugin-sdk/llm";
import type { NativeImageContent } from "../native-images.js";
type PendingImage = {
    sequence: number;
    images: NativeImageContent[];
    delivered: boolean;
    onDelivered: (takeOver: boolean) => void;
    onUndelivered: () => void;
};
export declare class ImageSteerRun {
    readonly sessionId: string;
    readonly sessionKey: string;
    private readonly pending;
    private chars;
    private sequence;
    private lastHandoff;
    private ready;
    private closed;
    constructor(sessionId: string, sessionKey: string);
    prepare(text: string, images: NativeImageContent[], callbacks: Pick<PendingImage, "onDelivered" | "onUndelivered">): {
        text: string;
        discard: () => void;
    } | undefined;
    /** A later text steer already owns the output, even if an image has yet to arrive. */
    noteTextHandoff(): void;
    enable(): void;
    resolve(reference: string, received: Set<PendingImage>): NativeImageContent[];
    confirm(received: Set<PendingImage>): void;
    close(): void;
}
export declare function startImageSteerRun(sessionId: string, sessionKey: string): ImageSteerRun;
export declare function findImageSteerRun(sessionId: string, sessionKey: string | undefined): ImageSteerRun | undefined;
/** Project only the model request. The OpenClaw transcript retains the text reference. */
export declare function projectSteeredImages(context: Context, run?: ImageSteerRun): Context;
export {};
