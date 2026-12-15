import { execFile, spawn } from "node:child_process";
import { constants } from "node:os";
import { Readable, Writable } from "node:stream";

export const SEARCH_LIMITS = {
  timeoutMs: 10_000,
  rssBytes: 256 * 1024 * 1024,
  inputBytes: 16 * 1024 * 1024,
};
const EFFECTFUL_FIND = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

type GuardOptions = {
  command: "grep" | "find";
  args: string[];
  definition?: string;
  shell?: string;
  input?: Readable;
  output?: Writable;
  error?: Writable;
  timeoutMs?: number;
  rssBytes?: number;
  inputBytes?: number;
  shellContext?: string;
};
type Attempt = {
  code: number;
  signal: keyof typeof constants.signals | null;
  outputBytes: number;
  tripped: boolean;
  tripReason?: string;
};

/** 仅重放有界、已读完的 stdin；大输入/交互流直接真实命令单次执行。 */
async function captureInput(
  input: Readable,
  limit: number,
): Promise<{ prefix: Buffer; complete: boolean }> {
  if (input.readableEnded || input.destroyed) return { prefix: Buffer.alloc(0), complete: true };
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (complete: boolean) => {
      input.pause();
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onEnd);
      clearTimeout(timer);
      resolve({ prefix: Buffer.concat(chunks, size), complete });
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = Math.max(0, limit - size);
      chunks.push(bytes.subarray(0, room));
      size += Math.min(room, bytes.length);
      if (bytes.length > room) {
        input.pause();
        input.unshift(bytes.subarray(room));
        finish(false);
      }
    };
    const onEnd = () => finish(true);
    const timer = setTimeout(() => finish(false), 250);
    input.on("data", onData).once("end", onEnd).once("error", onEnd);
    input.resume();
  });
}

function processTreeRss(pid: number, callback: (bytes: number | null) => void): void {
  execFile(
    "/bin/ps",
    ["-axo", "pid=,ppid=,pgid=,rss="],
    { timeout: 1000, maxBuffer: 1024 * 1024 },
    (error, stdout) => {
      if (error) return callback(null);
      const rows = stdout
        .trim()
        .split("\n")
        .map((line) => line.trim().split(/\s+/).map(Number));
      const owned = new Set([pid, ...rows.filter((row) => row[2] === pid).map((row) => row[0])]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [child, parent] of rows) {
          if (owned.has(parent) && !owned.has(child)) {
            owned.add(child);
            changed = true;
          }
        }
      }
      callback(
        rows.reduce((total, [child, , , rss]) => total + (owned.has(child) ? rss * 1024 : 0), 0),
      );
    },
  );
}

export async function runSearchGuard(options: GuardOptions): Promise<number> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;
  const shell = options.shell ?? (process.platform === "win32" ? "bash.exe" : "/bin/bash");
  const effectful =
    options.command === "find" && options.args.some((arg) => EFFECTFUL_FIND.has(arg));
  const captured = await captureInput(input, options.inputBytes ?? SEARCH_LIMITS.inputBytes);
  let interrupted = 0;

  const attempt = (shadow: boolean): Promise<Attempt> =>
    new Promise((resolve) => {
      // 父 guard 被强杀时，同组 watchdog 仍保证影子搜索最终退出。
      const timeout = options.timeoutMs ?? SEARCH_LIMITS.timeoutMs;
      const hardLimit =
        process.platform === "linux"
          ? `ulimit -v ${Math.ceil(Math.max(128 * 1024 * 1024, 2 * (options.rssBytes ?? SEARCH_LIMITS.rssBytes)) / 1024)} || exit 125\n`
          : "";
      const watchdog = `(/bin/sleep ${(timeout + 1000) / 1000}; builtin kill -KILL -- -$$) </dev/null >/dev/null 2>&1 3<&- &\n`;
      // Node passes fd 3 as a socket; Linux cannot reopen it through /dev/fd/3.
      // macOS Bash 3 requires the original direct path to preserve the context.
      const contextSource = process.platform === "linux" ? "<(/bin/cat <&3)" : "/dev/fd/3";
      const restore =
        options.shellContext && shadow
          ? `builtin source ${contextSource} || { printf "Cannot restore search shell context\\n" >&2; exit 125; }\n`
          : "";
      const script = `${hardLimit}${watchdog}${restore}builtin exec 3<&-\n${shadow ? 'builtin eval "$NUWAX_SEARCH_FUNCTION"\n"$@"' : 'builtin command "$@"'}`;
      const child = spawn(
        shell,
        ["--noprofile", "--norc", "-c", script, "nuwax-search", options.command, ...options.args],
        {
          env: {
            ...process.env,
            BASH_ENV: "",
            NUWAX_SEARCH_FUNCTION: shadow ? options.definition : "",
          },
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe", "pipe"],
        },
      );
      let outputBytes = 0;
      let tripped = false;
      let tripReason: string | undefined;
      let settled = false;
      let polling = false;
      const kill = () => {
        if (!child.pid) return;
        try {
          if (process.platform !== "win32") process.kill(-child.pid!, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      };
      const stop = (reason: string) => {
        if (!settled) {
          tripped = true;
          tripReason ??= reason;
          kill();
        }
      };
      const onInterrupt = () => {
        interrupted = 130;
        stop("cancelled");
      };
      const onTerminate = () => {
        interrupted = 143;
        stop("cancelled");
      };
      const outputClosed = (cause: Error & { code?: string }) => {
        // A reader such as head has enough data. Stop the whole group without replay.
        interrupted = cause.code === "EPIPE" ? 141 : 1;
        stop("output closed");
      };
      output.once("error", outputClosed);
      process.once("SIGINT", onInterrupt);
      process.once("SIGTERM", onTerminate);
      const deadline = setTimeout(() => stop("timeout"), timeout);
      const monitor =
        process.platform !== "win32"
          ? setInterval(() => {
              if (polling || !child.pid || settled) return;
              polling = true;
              processTreeRss(child.pid, (bytes) => {
                polling = false;
                // 无法监测时也中止影子命令，避免降级为不受限的长跑进程。
                if (
                  !settled &&
                  (bytes === null || bytes > (options.rssBytes ?? SEARCH_LIMITS.rssBytes))
                )
                  stop(bytes === null ? "monitor unavailable" : "memory");
              });
            }, 100)
          : undefined;
      child.stdout.on("data", (data: Buffer) => {
        outputBytes += data.length;
      });
      child.stdout.pipe(output, { end: false });
      child.stderr.pipe(error, { end: false });
      child.stdin.on("error", () => {
        /* 搜索提前结束时 EPIPE 不应泄漏为未处理异常。 */
      });
      const contextPipe = child.stdio[3] as Writable;
      contextPipe.on("error", () => {});
      contextPipe.end(shadow ? options.shellContext : "");
      child.stdin.write(captured.prefix);
      if (captured.complete) child.stdin.end();
      else input.pipe(child.stdin);
      const finish = (code: number, signal: keyof typeof constants.signals | null) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        if (monitor) clearInterval(monitor);
        output.off("error", outputClosed);
        process.off("SIGINT", onInterrupt);
        process.off("SIGTERM", onTerminate);
        kill();
        input.unpipe(child.stdin);
        if (!captured.complete) input.pause();
        resolve({ code, signal, outputBytes, tripped, tripReason });
      };
      child.once("error", () => finish(127, null));
      child.once("close", (code, signal) => finish(code ?? 1, signal));
    });

  const status = (result: Attempt) =>
    interrupted ||
    (result.tripped ? 124 : result.signal ? 128 + constants.signals[result.signal] : result.code);

  // Windows 无 POSIX 进程组/RSS 监测；有副作用的 find 也不能重试。
  if (!options.definition || effectful || !captured.complete || process.platform === "win32") {
    const real = await attempt(false);
    return status(real);
  }
  const first = await attempt(true);
  // Bash reports a killed *inner* command as 128 + signal instead of a signal on the shell.
  if (interrupted || [130, 141, 143].includes(status(first))) return status(first);
  if (
    first.outputBytes === 0 &&
    (first.tripped || first.signal || [2, 126, 127, 137].includes(first.code))
  ) {
    error.write(
      "[nuwax search] shadow search failed before producing results (" +
        (first.tripReason ?? first.signal ?? first.code) +
        "); using command " +
        options.command +
        "\n",
    );
    const real = await attempt(false);
    return status(real);
  }
  return status(first);
}
