# Bash 影子搜索熔断

ACP 的 `PreToolUse` 在包含独立 `grep` / `find` 命令词的 Bash 输入前加入包装。只有 shell 已定义同名函数时才启用；没有函数、显式 `command grep/find`、其他工具均保留原执行入口。用户钩子继续保留。SDK 的 CLI 路径仍走 `claudeCliPath()`；不依赖旧版 SDK 的 `vendor/ripgrep` 布局，不修改用户 shell snapshot、PATH 或配置。

- 每次影子尝试及真实命令回退各有 10 秒 deadline，回退最多一次。独立进程组及同组 watchdog 用于取消和父 guard 被强杀后的最终清理。
- 每 100 ms 检查搜索进程组及后代 RSS，默认阈值 256 MiB；无法监测也中止。**这是事后熔断，macOS 不保证硬内存上限。** Linux 另设 512 MiB 虚拟内存硬限额；该平台仍需真实运行验收。guard 自身不计入搜索 RSS。
- 仅无标准输出结果，且信号退出、超限或 exit 2/126/127/137 时回退 `builtin command grep/find`。标准错误保留；grep exit 1（无匹配）、其他失败、已有部分结果均不重试。SIGINT、SIGTERM 及下游提前关闭管道（如 head）停止搜索，不回退。
- find 含 `-exec/-execdir/-ok/-okdir/-delete/-fprint/-fprint0/-fprintf/-fls` 时直接真实命令单次执行，仍受 deadline 与 RSS 保护。
- stdin 最多暂存 16 MiB、等待 250 ms；已读完的输入可在回退时重放。超大或持续输入直接真实命令单次执行；标准输出/错误流式传递，不积累完整搜索结果。
- shell 的变量、函数及选项通过匿名 FD3 传入，不落盘、不打印。上下文最多 1 MiB / 500 ms，超限或不可读时提示固定原因，直接真实命令单次执行。正常还原保留 helper、未导出变量和引号参数；重复注入不会把包装自身作为影子函数。还原脚本失败时明确失败，不重放。

当前接入仅启用 macOS/Linux 的 Bash。Windows 保留现有执行方式，需另行验证进程树限额及 Git Bash 描述符兼容性后启用。不承诺恶意函数主动脱离进程组、依赖额外自定义描述符或任意混淆 shell 写法的隔离。

本地验证：`npm run build` 后运行 `npx vitest run src/tests/search-guard.test.ts`。用固定 48 MiB 分配及短 sleep 验证限额，不用真实 OOM 压测。正式客户端打包、Linux 与 Windows 验收分别记录。

## NW-335 验收记录（2026-12-15）

基线 cc6f559 的会话未注册 Bash 搜索保护。macOS 本地 Bash 用返回 2 的同名函数模拟失效，原命令无结果，接入后从标准输入找回 needle。另用仅结束自身的内层子进程复现退出码 137，验证无输出时只回退一次。中断退出码为 130，下游 head 提早关闭时搜索返回 141，均未重新运行。

运行 `npm run build`、`npm run test:run` 和 `npm pack --dry-run` 验证构建、行为与发布文件清单。未重放整机 OOM，未使用线上账号或真实故障快照。Linux 环境、实际 SDK 会话、客户端内置资源和安装包未验。该分支合并后还需客户端重新构建并消费新版 ACP。
