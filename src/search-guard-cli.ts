import { runSearchGuard } from "./search-guard.js";
import { Socket } from "node:net";

async function readContext(): Promise<{ value?: string; fallback?: string }> {
  if (process.env.NUWAX_SEARCH_CONTEXT !== "1") return {};
  const chunks: Buffer[] = [];
  let bytes = 0;
  let stream: Socket;
  try {
    stream = new Socket({ fd: 3, readable: true, writable: false });
  } catch {
    return { fallback: "context unavailable" };
  }
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    stream.destroy(new Error("timeout"));
  }, 500);
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return { fallback: "context limit" };
      chunks.push(chunk as Buffer);
    }
    return { value: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return { fallback: timedOut ? "context timeout" : "context unavailable" };
  } finally {
    clearTimeout(deadline);
    stream.destroy();
  }
}

const command = process.argv[2];
if (command !== "grep" && command !== "find") {
  process.stderr.write("Unsupported search command\n");
  process.exitCode = 2;
} else {
  try {
    const context = await readContext();
    if (context.fallback)
      process.stderr.write(`[nuwax search] ${context.fallback}; using command ${command}\n`);
    process.exitCode = await runSearchGuard({
      command,
      args: process.argv.slice(3),
      definition: context.fallback ? undefined : process.env.NUWAX_SEARCH_FUNCTION,
      shell: process.env.NUWAX_SEARCH_SHELL,
      shellContext: context.value,
    });
  } catch {
    process.stderr.write("Search guard failed\n");
    process.exitCode = 2;
  }
}
