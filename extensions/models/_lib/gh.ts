/**
 * The one way branch-check reaches GitHub: the gh CLI, signed in by the
 * person running it. Tests pass a fake `Gh` instead of {@link makeRealGh}.
 *
 * @module
 */

/** What one gh call gave back. `code` is null when it never ran or was killed. */
export interface GhResult {
  /** The exit code, or null if gh could not start or hit its time limit. */
  code: number | null;
  /** Standard output, up to {@link MAX_OUTPUT} bytes (the end of it for long output). */
  stdout: string;
  /** Standard error, up to {@link MAX_OUTPUT} bytes. */
  stderr: string;
  /** True when the call was killed at its time limit. */
  timedOut: boolean;
}

/** Options for one gh call. */
export interface GhOptions {
  /** Time limit in milliseconds; {@link DEFAULT_TIMEOUT_MS} when left out. */
  timeoutMs?: number;
}

/** Runs gh with these arguments. */
export type Gh = (args: string[], options?: GhOptions) => Promise<GhResult>;

/** The time limit of one gh call unless the caller sets another. */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** The most output kept from one stream. Longer output keeps its end. */
export const MAX_OUTPUT = 8 * 1024 * 1024;

async function readTail(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      while (size - chunks[0].length >= MAX_OUTPUT) {
        size -= chunks.shift()!.length;
      }
    }
  } catch {
    // Cancelled at the time limit: keep what was read.
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(
    size > MAX_OUTPUT ? all.subarray(size - MAX_OUTPUT) : all,
  );
}

/**
 * A {@link Gh} that runs the gh CLI at `path`. gh uses its own sign-in; no
 * token is read or passed here. At the time limit gh is killed and its
 * output streams are cancelled, so a child that holds them open can't keep
 * the run waiting.
 */
export function makeRealGh(path = "gh"): Gh {
  return async (args, options = {}) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let child: Deno.ChildProcess;
    try {
      // swamp-quality-ignore deno-command
      child = new Deno.Command(path, {
        args,
        env: {
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
    } catch (error) {
      return {
        code: null,
        stdout: "",
        stderr: `gh could not start: ${
          error instanceof Error ? error.message : String(error)
        }`,
        timedOut: false,
      };
    }
    const stop = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      stop.abort();
    }, timeoutMs);
    try {
      const [stdout, stderr, status] = await Promise.all([
        readTail(child.stdout, stop.signal),
        readTail(child.stderr, stop.signal),
        child.status,
      ]);
      return { code: timedOut ? null : status.code, stdout, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  };
}
