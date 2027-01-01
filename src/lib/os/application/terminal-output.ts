/** The newest output of a terminal, each byte known by its place since the
 *  terminal opened. A reader names the place it has read to, so it can come back
 *  after an interruption and miss nothing that is still kept. */
export class TerminalOutput {
  private chunks: Uint8Array[] = [];
  private kept = 0;
  private readonly waiting = new Set<() => void>();
  private readonly limit: number;
  /** All bytes that were shown, kept or not. */
  end = 0;
  closed = false;

  constructor(limit = 1024 * 1024) {
    this.limit = limit;
  }

  push(data: Uint8Array, droppedBytes: number): void {
    if (droppedBytes) {
      this.chunks = [];
      this.kept = 0;
      this.end += droppedBytes;
    }
    this.chunks.push(data);
    this.kept += data.length;
    this.end += data.length;
    while (this.kept > this.limit && this.chunks.length > 1) this.kept -= this.chunks.shift()!.length;
    this.wake();
  }

  /** Before the worker repeats what it has kept: places stay the same. */
  restart(): void {
    this.chunks = [];
    this.kept = this.end = 0;
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  /** What follows `from`, at most `max` bytes. `from` in the answer is later than
   *  asked when that part is gone. */
  read(from: number, max = 256 * 1024): { from: number; data: Uint8Array } {
    let at = this.end - this.kept;
    const start = Math.max(from, at);
    const parts: Uint8Array[] = [];
    let length = 0;
    for (const chunk of this.chunks) {
      const next = at + chunk.length;
      if (next > start && length < max) {
        const part = chunk.subarray(Math.max(0, start - at), Math.max(0, start - at) + max - length);
        parts.push(part);
        length += part.length;
      }
      at = next;
    }
    return { from: start, data: Buffer.concat(parts) };
  }

  /** Until there is something after `from`, the terminal ends, or time is up. */
  async after(from: number, waitMs: number): Promise<void> {
    for (const until = Date.now() + waitMs; this.end <= from && !this.closed; ) {
      const left = until - Date.now();
      if (left <= 0) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.waiting.add(done);
      });
    }
  }

  private wake(): void {
    for (const done of [...this.waiting]) done();
  }
}

/** Terminal output as plain text for a model: no colours, no cursor movements,
 *  and of a line that was written over and over only its last state. */
export function plainText(data: Uint8Array): string {
  return new TextDecoder()
    .decode(data)
    // Titles and other strings for the terminal itself, then all its commands.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[PX^_][^\x1b]*\x1b\\|[ -/]*[0-~])/g, "")
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => {
      let shown = line.slice(line.lastIndexOf("\r") + 1);
      // eslint-disable-next-line no-control-regex
      while (/[^\b]\x08/.test(shown)) shown = shown.replace(/[^\b]\x08/g, "");
      // eslint-disable-next-line no-control-regex
      return shown.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    })
    .join("\n");
}
