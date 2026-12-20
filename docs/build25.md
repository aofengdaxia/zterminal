# Build 25 · 一键注册 MCP

在运行 IDE 的普通系统账号下打开 zterminal，进入 **齿轮 → 设置 → MCP 接入**。打开此页会检测本机客户端，启动应用时不会改写配置。

1. Mac 把 `zterminal.app` 放到 `/Applications`，MCP 在应用包内。Linux 将同版 `zterminal-mcp` 安装到 `/usr/local/bin`、`/opt/zterminal/bin` 或 `/usr/bin`，由管理员或当前账号拥有，权限 0755。
2. 选择接入方式。只想先让 IDE 识别工具，可以保留「本机服务」。要通过执行机操作服务器，先按下节准备配对。
3. 列表会预选可注册的客户端，可以取消勾选。点「一键注册」，核对系统窗口中的客户端、系统账号、接入方式和文件工具后确认一次。取消不会写入配置。
4. 查看每个客户端的结果。重启这些客户端或重新加载 MCP。可在 Codex 运行 `codex mcp list`，在 Claude Code 运行 `claude mcp list`，在 Qoder CLI 运行 `qodercli mcp list`。客户端自身可能要求确认是否信任该工具。

**注册不会共享已保存的 SSH 主机。** 本机模式只验证 MCP 握手和工具列表。查询本机后台状态还需要运行 `zterminald`，普通状态通道不返回主机。Mac 包含 MCP 提交端，未内置 Linux 执行机。

## 接入已配对执行机

1. 在桌面账号的「设置 → 执行机与助手」完成[配对、受限公钥安装与授权](build22.md)，验证并启动代理。复制「MCP 接入码」。例如 `501:502:deploy` 表示代理账号 UID 501、助手账号 UID 502、配对名 deploy。接入码没有密码或私钥，不能代替系统身份。
2. 在**运行 IDE 的独立助手账号**中打开 zterminal，进入「设置 → MCP 接入 → 已配对执行机」。粘贴接入码。文件工具默认关闭，上传和下载仍需分别获得执行机授权。同一账号下的客户端共享已批准的权限。
3. 选择客户端并注册。程序会用本机 MCP 查询一次 `zterminal_status`。账号不匹配、代理未启动或执行机验证失败时停止本次写入。验证不会上传文件、创建收发目录或执行 Shell 命令。
4. 重启 IDE 后，让助手调用 `zterminal_status` 和 `zterminal_list_hosts`，核对执行机名称、可见主机及操作。查询不到主机时，请执行机维护者检查接收账号的授权。

## 检测范围

只检测默认用户配置、常见应用目录和命令安装位置。残留配置也可能被识别。未检测到时可先启动客户端一次再重新检测。使用自定义用户目录、其他版本或其他兼容客户端时，展开「其他客户端与手动配置」，按实际位置合并相应片段。不会改写工作区或项目文件。

| 客户端 | 默认用户配置 |
| --- | --- |
| Codex | `~/.codex/config.toml`，使用 `mcp_servers.zterminal` |
| Claude Code | `~/.claude.json` 的用户级 `mcpServers`，保留项目配置 |
| Qoder | `~/.qoder/settings.json`，优先使用已存在的 `Qoder/User/mcp.json` 或 `~/.qoder/mcp.json` |
| Cursor | `~/.cursor/mcp.json` |
| TRAE、TRAE CN | `Trae/User/mcp.json`、`Trae CN/User/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Antigravity | `~/.gemini/config/mcp_config.json`，只有旧文件存在时沿用 `~/.gemini/antigravity/mcp_config.json` |
| VS Code | `Code/User/mcp.json`，使用 `servers.zterminal` |
| Gemini CLI | `~/.gemini/settings.json` |
| Claude Desktop（仅 Mac） | `Claude/claude_desktop_config.json` |

表中不带 `~/` 的位置以 Mac 的 `~/Library/Application Support/` 或 Linux 的 `~/.config/` 为起点。Windows 和离线演示版尚未接入该设置页。

## 移除与排查

- 点击「重新检测」查看磁盘中的注册状态。「已注册」表示本次选择与配置相符，客户端运行状态仍以 IDE 中的 MCP 列表为准。
- 点击单个客户端右侧的「移除」，只删除与所选模式、配对及文件工具完全匹配的 `zterminal`。切换模式或配对时，先用原设置移除，再选新设置注册。移除后需重新加载客户端。如需立即阻止新请求，请暂停代理或在执行机撤权。
- 同名条目不同、配置格式异常、文件大于 2 MiB、链接或权限不安全时跳过该项。检测到并发写入时，关闭相关客户端再重新检测。其他客户端可继续处理。不会用默认内容覆盖损坏的配置。
- 配置文件只在原生端处理，界面只收到客户端状态和新生成的配置片段。写入采用同目录私有临时文件和原子替换，最终文件权限为 0600。不会将原配置中的令牌复制到备份、日志或模型。

## 验证范围

Linux 隔离桌面验证了检测、系统确认与取消、批量写入、保留同名冲突、重复检测和单独移除。真实 Codex 通过生成的配置调用了本机状态工具，Claude Code 与 Qoder CLI 识别并连接了 MCP。其他客户端验证了配置文件和界面流程，尚未逐个实机验证厂商客户端。Mac 通用包完成交叉构建和静态签名校验，仍需真机复测。
