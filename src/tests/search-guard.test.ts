import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSearchGuard } from "../search-guard.js";
import { createSearchGuardHook, searchGuardPrelude } from "../search-guard-hook.js";

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const cli = resolve(fileURLToPath(new URL("../../dist/search-guard-cli.js", import.meta.url)));
const node = quote(process.execPath);
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "search-guard-"));
  file = join(dir, "file ' with spaces");
  writeFileSync(file, "needle\nother\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(definition: string, extra: Partial<Parameters<typeof runSearchGuard>[0]> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runSearchGuard({
    command: "grep",
    args: ["needle", file],
    definition,
    input: Readable.from([]),
    output: new Writable({
      write(chunk, _encoding, next) {
        stdout += chunk.toString();
        next();
      },
    }),
    error: new Writable({
      write(chunk, _encoding, next) {
        stderr += chunk.toString();
        next();
      },
    }),
    timeoutMs: 2000,
    ...extra,
  });
  return { code, stdout, stderr };
}

describe.skipIf(process.platform === "win32")("shadow search circuit breaker", () => {
  it.each(["grep() { return 2; }", "grep() { kill -KILL $$; }", "grep() { return 127; }"])(
    "falls back once with quoted arguments: %s",
    async (definition) => {
      expect(await run(definition)).toMatchObject({
        code: 0,
        stdout: "needle\n",
        stderr: expect.stringContaining("using command grep"),
      });
    },
  );

  it("falls back after a shadow subprocess is killed but respects cancellation", async () => {
    expect(await run("grep() { /bin/bash -c 'kill -KILL $$'; }")).toMatchObject({
      code: 0,
      stdout: "needle\n",
      stderr: expect.stringContaining("using command grep"),
    });
    for (const [signal, code] of [
      ["INT", 130],
      ["TERM", 143],
    ] as const) {
      for (const action of [`kill -${signal} $$`, `return ${code}`]) {
        expect(await run(`grep() { ${action}; }`)).toMatchObject({ code, stdout: "", stderr: "" });
      }
    }
  });

  it("stops cleanly when a downstream reader closes after the first line", () => {
    const command = `grep() { /usr/bin/yes needle; }\n${searchGuardPrelude(cli)}\ngrep needle | head -n 1\nprintf 'status=%s' "\${PIPESTATUS[0]}"`;
    const result = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", timeout: 4000 });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("needle\nstatus=141");
  });

  it("does not retry normal no-match or partial output", async () => {
    expect(await run("grep() { return 1; }")).toEqual({ code: 1, stdout: "", stderr: "" });
    expect(await run("grep() { printf partial; return 2; }")).toEqual({
      code: 2,
      stdout: "partial",
      stderr: "",
    });
  });

  it("does not replay results after a timeout", async () => {
    expect(await run("grep() { printf partial; sleep 60; }", { timeoutMs: 100 })).toMatchObject({
      code: 124,
      stdout: "partial",
      stderr: "",
    });
  });

  it("also bounds the real fallback and effectful find without repeating side effects", async () => {
    const fifo = join(dir, "input-fifo");
    execFileSync("mkfifo", [fifo]);
    expect(
      await run("grep() { return 2; }", { args: ["needle", fifo], timeoutMs: 100 }),
    ).toMatchObject({ code: 124, stdout: "" });
    const marker = join(dir, "effect-count");
    expect(
      await run("find() { return 2; }", {
        command: "find",
        timeoutMs: 100,
        args: [file, "-exec", "/bin/sh", "-c", `printf once >>${quote(marker)}; sleep 60`, ";"],
      }),
    ).toHaveProperty("code", 124);
    expect(readFileSync(marker, "utf8")).toBe("once");
  });

  it("kills a hanging shadow group at its deadline", async () => {
    const result = await run(`grep() { ${node} -e 'setInterval(()=>{},1000)'; }`, {
      timeoutMs: 200,
    });
    expect(result).toMatchObject({
      code: 0,
      stdout: "needle\n",
      stderr: expect.stringContaining("(timeout)"),
    });
  });

  it("trips the RSS limit with a bounded 48MiB fixture, before the deadline", async () => {
    const result = await run(
      process.platform === "linux"
        ? "grep() { /bin/sleep 60; }"
        : `grep() { ${node} -e 'const b=Buffer.alloc(48*1024*1024,1);setInterval(()=>b[0],1000)'; }`,
      { rssBytes: (process.platform === "linux" ? 1 : 64) * 1024 * 1024, timeoutMs: 3000 },
    );
    expect(result).toMatchObject({
      code: 0,
      stdout: "needle\n",
      stderr: expect.stringContaining("(memory)"),
    });
  });

  it("replays bounded stdin without losing bytes on fallback", async () => {
    expect(
      await run("grep() { cat >/dev/null; return 2; }", {
        args: ["needle"],
        input: Readable.from(["other\n", "needle\n"]),
      }),
    ).toMatchObject({ code: 0, stdout: "needle\n" });
  });

  it("routes large stdin directly to the real command once", async () => {
    const marker = join(dir, "shadow-ran");
    const result = await run(`grep() { touch ${quote(marker)}; return 2; }`, {
      args: ["needle"],
      inputBytes: 8,
      input: Readable.from(["needle\n" + "other\n".repeat(1000)]),
    });
    expect(result).toEqual({ code: 0, stdout: "needle\n", stderr: "" });
    expect(existsSync(marker)).toBe(false);
  });

  it("executes effectful find exactly once without trying the shadow", async () => {
    const marker = join(dir, "effect-count");
    const result = await run(`find() { printf shadow >>${quote(marker)}; return 2; }`, {
      command: "find",
      args: [file, "-exec", "/bin/sh", "-c", `printf once >>${quote(marker)}`, ";"],
    });
    expect(result.code).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("once");
  });

  it("runs the compiled wrapper after a snapshot function, preserving args and stdin", () => {
    const command = `grep() { cat >/dev/null; return 2; }\n${searchGuardPrelude(cli)}\nprintf 'needle\\nother\\n' | grep -F -e needle`;
    expect(
      execFileSync("/bin/bash", ["-c", command], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ).toBe("needle\n");
    const absent = `${searchGuardPrelude(cli)}\ngrep -F -e needle ${quote(file)}`;
    expect(execFileSync("/bin/bash", ["-c", absent], { encoding: "utf8" })).toBe("needle\n");
  });

  it("preserves shell helpers, non-exported variables and repeated injection", () => {
    const command = `private_value='snapshot-value'\nreadonly private_value\nhelper() { printf '%s\\n' "$private_value"; }\ngrep() { helper; }\n${searchGuardPrelude(cli)}\n${searchGuardPrelude(cli)}\ngrep ignored`;
    expect(
      execFileSync("/bin/bash", ["-c", command], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ).toBe("snapshot-value\n");
  });

  it("restores a find function and its private shell context through the wrapper", () => {
    const command = `private_value='private context'\nhelper() { printf '%s:%s\\n' "$private_value" "$1"; }\nfind() { helper "$1"; }\n${searchGuardPrelude(cli)}\nfind ${quote(file)}`;
    const result = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", timeout: 4000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`private context:${file}\n`);
    expect(result.stderr).toBe("");
  });

  it.each(["oversize", "stalled"])(
    "bounds %s context and falls back once without logging values",
    async (kind) => {
      const child = spawn(process.execPath, [cli, "grep", "needle", file], {
        env: {
          ...process.env,
          NUWAX_SEARCH_CONTEXT: "1",
          NUWAX_SEARCH_FUNCTION: "grep() { printf wrong; }",
        },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr!.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      const context = child.stdio[3] as Writable;
      context.on("error", () => {});
      const ended = new Promise<number | null>((done) => child.once("close", done));
      if (kind === "oversize") context.end("private-context-value".repeat(60_000));
      expect(await ended).toBe(0);
      expect(stdout).toBe("needle\n");
      expect(stderr).toContain(kind === "oversize" ? "context limit" : "context timeout");
      expect(stderr).not.toContain("private-context-value");
      context.destroy();
    },
  );

  it.each(["SIGINT", "SIGTERM"] as const)(
    "cancels the shadow process tree on %s without fallback",
    async (signal) => {
      const marker = join(dir, "pid");
      const child = spawn(process.execPath, [cli, "grep", "needle", file], {
        env: {
          ...process.env,
          NUWAX_SEARCH_FUNCTION: `grep() { ${node} -e ${quote(`require('fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000)`)}; }`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (data) => {
        output += data.toString();
      });
      const ended = new Promise<number | null>((done) => child.once("close", done));
      for (let i = 0; i < 100 && !existsSync(marker); i++)
        await new Promise((done) => setTimeout(done, 10));
      expect(existsSync(marker)).toBe(true);
      const pid = Number(readFileSync(marker, "utf8"));
      child.kill(signal);
      expect(await ended).toBe(signal === "SIGINT" ? 130 : 143);
      expect(output).toBe("");
      // 允许 init 回收已杀死的子进程；不能留下仍在运行的计算进程。
      const state = (() => {
        try {
          return execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
            encoding: "utf8",
          }).trim();
        } catch {
          return "";
        }
      })();
      expect(state === "" || state.startsWith("Z")).toBe(true);
    },
  );

  it("eventually kills only its own shadow group if the parent guard is killed", async () => {
    const marker = join(dir, "shadow-pid");
    const runner = `import { runSearchGuard } from ${JSON.stringify(new URL("../../dist/search-guard.js", import.meta.url).href)};import {Readable} from 'node:stream';await runSearchGuard({command:'grep',args:['needle',${JSON.stringify(file)}],definition:${JSON.stringify(`grep() { printf '%s' $$ >${quote(marker)}; sleep 60; }`)},timeoutMs:500,input:Readable.from([])});`;
    const guard = spawn(process.execPath, ["--input-type=module", "-e", runner], {
      stdio: "ignore",
    });
    const ended = new Promise<void>((done) => guard.once("close", () => done()));
    for (let i = 0; i < 100 && !existsSync(marker); i++)
      await new Promise((done) => setTimeout(done, 10));
    expect(existsSync(marker)).toBe(true);
    const pid = Number(readFileSync(marker, "utf8"));
    guard.kill("SIGKILL");
    await ended;
    await new Promise((done) => setTimeout(done, 1700));
    const state = (() => {
      try {
        return execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
          encoding: "utf8",
        }).trim();
      } catch {
        return "";
      }
    })();
    expect(state === "" || state.startsWith("Z")).toBe(true);
  });
});

it("only rewrites Bash search input and preserves timeout/background options", async () => {
  const hook = createSearchGuardHook();
  const output = await hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "grep needle file", timeout: 5000 },
      tool_use_id: "test",
      session_id: "test",
      transcript_path: "",
      cwd: dir,
    },
    "test",
    { signal: new AbortController().signal },
  );
  if (process.platform === "win32") {
    expect(output).toEqual({});
    return;
  }
  expect(output).toHaveProperty("hookSpecificOutput.updatedInput.timeout", 5000);
  expect(output).toHaveProperty(
    "hookSpecificOutput.updatedInput.command",
    expect.stringContaining("grep needle file"),
  );
});
