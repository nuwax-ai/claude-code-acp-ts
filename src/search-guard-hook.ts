import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { fileURLToPath } from "node:url";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** 在 SDK 读完 shell snapshot 后覆盖已有函数，不改用户快照或 PATH。 */
export function searchGuardPrelude(
  cliPath = fileURLToPath(new URL("./search-guard-cli.js", import.meta.url)),
): string {
  const snapshot = `_nuwax_search_context() {
  local _nuwax_ctx_name
  for _nuwax_ctx_name in $(builtin compgen -v); do
    [[ "$_nuwax_ctx_name" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || continue
    case "$_nuwax_ctx_name" in
      BASH|BASHOPTS|BASHPID|BASH_ALIASES|BASH_CMDS|BASH_ARGC|BASH_ARGV|BASH_ARGV0|BASH_COMMAND|BASH_EXECUTION_STRING|BASH_LINENO|BASH_SOURCE|BASH_SUBSHELL|BASH_VERSINFO|BASH_VERSION|EUID|UID|PPID|SHELLOPTS|GROUPS|FUNCNAME|LINENO|PIPESTATUS|DIRSTACK|RANDOM|SRANDOM|SECONDS|_|_nuwax_ctx_*|NUWAX_SEARCH_*) continue ;;
    esac
    builtin declare -p "$_nuwax_ctx_name" 2>/dev/null
  done
  builtin declare -f
  builtin export -pf
  builtin shopt -p
  builtin set +o
  :
}`;
  return (
    'if [ -n "${BASH_VERSION:-}" ] && (builtin declare -F grep || builtin declare -F find) >/dev/null; then\n' +
    snapshot +
    "\n" +
    ["grep", "find"]
      .map(
        (
          name,
        ) => `if builtin declare -F ${name} >/dev/null && [ "\${_nuwax_${name}_guarded:-}" != 1 ]; then
  _nuwax_${name}_definition="$(builtin declare -f ${name})"
  _nuwax_${name}_guarded=1
  ${name}() {
    NUWAX_SEARCH_CONTEXT=1 NUWAX_SEARCH_FUNCTION="$_nuwax_${name}_definition" NUWAX_SEARCH_SHELL="$BASH" ${quote(process.execPath)} ${quote(cliPath)} ${name} "$@" 3< <(_nuwax_search_context 2>/dev/null)
  }
fi`,
      )
      .join("\n") +
    "\nfi"
  );
}

export const createSearchGuardHook = (): HookCallback => async (input) => {
  if (process.platform === "win32") return {};
  if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") return {};
  const data = input.tool_input as Record<string, unknown> | null;
  if (typeof data?.command !== "string") return {};
  if (!/(?:^|[\s;|&()])(?:grep|find)(?=[\s;|&()]|$)/.test(data.command)) return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...data, command: `${searchGuardPrelude()}\n${data.command}` },
    },
  };
};
