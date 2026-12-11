import type { InferUITools, UIMessage } from "ai";
import type { SquatTools } from "./agent";
import type { RunMetadata, TraceEvent } from "./schemas";

/** End-to-end typed UI message: metadata, custom data parts, and every tool's input/output. */
export type SquatDataParts = { trace: TraceEvent & { at: number } };
export type SquatUIMessage = UIMessage<RunMetadata, SquatDataParts, InferUITools<SquatTools>>;
