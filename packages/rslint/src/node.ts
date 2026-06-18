import { spawn, ChildProcess } from 'child_process';
import { createRequire } from 'node:module';
import type {
  RslintServiceInterface,
  RSlintOptions,
  PendingMessage,
  IpcMessage,
} from './types.js';

const require = createRequire(import.meta.url);

/**
 * Resolve the rslint Go binary from the matching `@rslint/native-<tuple>`
 * platform package (its `./bin` export) — the same resolution the CLI launcher
 * (`bin/rslint.cjs`) uses. Linux tries gnu then musl (Go is statically linked,
 * so the libc split is irrelevant to it).
 */
function resolveRslintBinary(): string {
  const arch = process.arch;
  const tuples =
    process.platform === 'linux'
      ? [`linux-${arch}-gnu`, `linux-${arch}-musl`]
      : process.platform === 'win32'
        ? [`win32-${arch}-msvc`]
        : [`${process.platform}-${arch}`];
  for (const tuple of tuples) {
    try {
      return require.resolve(`@rslint/native-${tuple}/bin`);
    } catch {
      // not installed for this tuple; try the next
    }
  }
  throw new Error(
    `rslint: no native binary for ${process.platform}-${arch} ` +
      `(looked for @rslint/native-{${tuples.join(',')}})`,
  );
}

/**
 * Node.js implementation of RslintService using child processes
 */
export class NodeRslintService implements RslintServiceInterface {
  private nextMessageId: number;
  private readonly pendingMessages: Map<number, PendingMessage>;
  private readonly rslintPath: string;
  private readonly process: ChildProcess;
  private chunks: Buffer[];
  private chunkSize: number;
  private expectedSize: number | null;
  // Set once the process can no longer answer (crashed or terminated). Guards
  // sendMessage so requests made after death reject immediately instead of
  // registering a pending that nothing will ever resolve.
  private dead: boolean;
  // True once close() has sent the graceful 'exit' signal: the peer's exit is
  // then EXPECTED (not a crash), so the exit handler resolves in-flight
  // requests instead of rejecting them — otherwise close()'s pending 'exit'
  // request could reject and surface as an unhandledRejection.
  private closing: boolean;

  constructor(options: RSlintOptions = {}) {
    this.nextMessageId = 1;
    this.pendingMessages = new Map();
    this.rslintPath = options.rslintPath || resolveRslintBinary();
    this.dead = false;
    this.closing = false;

    this.process = spawn(this.rslintPath, ['--api'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      cwd: options.workingDirectory || process.cwd(),
      env: {
        ...process.env,
      },
    });

    // Set up binary message reading
    this.process.stdout!.on('data', (data) => {
      this.handleChunk(data);
    });

    // If the process dies, reject every in-flight request — otherwise their
    // promises hang forever, since the Go peer can no longer answer. Mirrors the
    // browser backend's worker.onerror reject-all-pending (browser.ts).
    this.process.on('error', (err) => {
      this.dead = true;
      this.rejectAllPending(new Error(`rslint process error: ${err.message}`));
    });
    this.process.on('exit', (code, signal) => {
      this.dead = true;
      if (this.closing) {
        // Expected shutdown: close() asked the peer to exit. Settle in-flight
        // requests (the 'exit' request itself) by resolving — the peer may exit
        // before we read its ack frame, and rejecting here would turn close()'s
        // pending into an unhandledRejection.
        this.resolveAllPending();
      } else {
        this.rejectAllPending(
          new Error(
            `rslint process exited unexpectedly (code=${code}, signal=${signal})`,
          ),
        );
      }
    });
    // Once the peer closes, further stdin writes raise EPIPE; swallow it so it
    // doesn't surface as an unhandled 'error' (pending requests are already
    // rejected by the exit/error handlers above).
    this.process.stdin!.on('error', () => {
      /* EPIPE after the peer closed — already handled by the exit/error handlers */
    });

    this.chunks = [];
    this.chunkSize = 0;
    this.expectedSize = null;
  }

  /**
   * Send a message to the rslint process
   */
  async sendMessage(kind: string, data: any): Promise<any> {
    return new Promise((resolve, reject) => {
      // Process already gone — fail fast instead of registering a pending that
      // no exit/error/terminate handler will ever reject (they only sweep
      // pendings that exist at the moment they fire).
      if (this.dead) {
        reject(new Error('rslint service is no longer running'));
        return;
      }
      // 'exit' is the graceful-shutdown signal — from here the peer is expected
      // to exit, so its 'exit' event must not be treated as a crash.
      if (kind === 'exit') {
        this.closing = true;
      }
      const id = this.nextMessageId++;
      const message: IpcMessage = { id, kind, data };

      // Register promise callbacks
      this.pendingMessages.set(id, { resolve, reject });

      // Write message length as 4 bytes in little endian
      const json = JSON.stringify(message);
      const jsonBuffer = Buffer.from(json, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32LE(jsonBuffer.length, 0);

      // Send message
      this.process.stdin!.write(Buffer.concat([length, jsonBuffer]));
    });
  }

  /**
   * Handle incoming binary data chunks
   */
  private handleChunk(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.chunkSize += chunk.length;

    // Process complete messages
    while (true) {
      // Read message length if we don't have it yet
      if (this.expectedSize === null) {
        if (this.chunkSize < 4) return;

        // Combine chunks to read the message length
        const combined = Buffer.concat(this.chunks);
        this.expectedSize = combined.readUInt32LE(0);

        // Remove length bytes from buffer
        this.chunks = [combined.subarray(4)];
        this.chunkSize -= 4;
      }

      // Check if we have the full message
      if (this.chunkSize < this.expectedSize) return;

      // Read the message content
      const combined = Buffer.concat(this.chunks);
      const message = combined.subarray(0, this.expectedSize).toString('utf8');

      // Handle the message
      try {
        const parsed: IpcMessage = JSON.parse(message);
        this.handleMessage(parsed);
      } catch (err) {
        console.error('Error parsing message:', err);
      }

      // Reset for next message
      this.chunks = [combined.subarray(this.expectedSize)];
      this.chunkSize = this.chunks[0].length;
      this.expectedSize = null;
    }
  }

  /**
   * Handle a complete message from rslint
   */
  private handleMessage(message: IpcMessage): void {
    const { id, kind, data } = message;
    const pending = this.pendingMessages.get(id);
    if (!pending) return;

    this.pendingMessages.delete(id);

    if (kind === 'error') {
      pending.reject(new Error(data.message));
    } else {
      pending.resolve(data);
    }
  }

  /**
   * Reject every in-flight request and clear the queue. Called when the process
   * dies (exit/error) or is terminated, so callers never hang on a process that
   * can no longer reply. No-op when nothing is pending (the normal close path).
   */
  private rejectAllPending(err: Error): void {
    if (this.pendingMessages.size === 0) return;
    for (const [, pending] of this.pendingMessages) {
      pending.reject(err);
    }
    this.pendingMessages.clear();
  }

  /**
   * Resolve every in-flight request (no payload) and clear the queue. Used on
   * the expected close() shutdown path so the 'exit' request settles cleanly
   * instead of rejecting. No-op when nothing is pending.
   */
  private resolveAllPending(): void {
    if (this.pendingMessages.size === 0) return;
    for (const [, pending] of this.pendingMessages) {
      pending.resolve(null);
    }
    this.pendingMessages.clear();
  }

  /**
   * Terminate the rslint process
   */
  terminate(): void {
    this.dead = true;
    if (this.process && !this.process.killed) {
      this.process.stdin!.end();
      this.process.kill();
    }
    this.rejectAllPending(new Error('rslint service terminated'));
  }
}
