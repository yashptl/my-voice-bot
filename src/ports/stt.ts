export type SttEventType = "update" | "start" | "eager" | "resumed" | "end";

/** `transcript` is the whole turn so far. */
export interface SttEvent {
  type: SttEventType;
  transcript: string;
  turnIndex: number;
}

export interface SttSession {
  /** One MIC_FORMAT frame (80 ms, 2560 bytes). */
  send(frame: ArrayBuffer): void;
  close(): void;
}

/**
 * Why speech recognition failed to open. `auth` (the key is refused) and `quota` (the credit is used
 * up) will not fix themselves; the rest may pass on a retry.
 */
export type SttErrorKind = "auth" | "quota" | "rate_limit" | "unavailable" | "bad_request" | "network";

export class SttError extends Error {
  readonly kind: SttErrorKind;
  /** The HTTP status of a refused upgrade. */
  readonly status?: number;

  constructor(kind: SttErrorKind, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "SttError";
    this.kind = kind;
    this.status = options.status;
  }
}

export interface SttOpenOptions {
  keyterms: string[];
  onEvent(e: SttEvent): void;
  onError(e: Error): void;
  onClose(): void;
}

export interface SttPort {
  readonly id: string;
  open(o: SttOpenOptions): Promise<SttSession>;
}
