# zterminal 开源方案调研与选型

2026-12-17 · [产品需求与验收清单](requirements.md) · [功能清单](features.md) · [技术选型](tech-stack.md) · [15 款工具的 AI 输入方式](terminal-ai-interaction.md) · 面向个人低频运维

## 1. 要不要开发

**建议先试用 Motty，暂缓从零开发终端。** 在 Linux 无桌面的测试进程中，Motty 已能通过 MCP 使用 SSH 和 SFTP，上传并运行 Python 和 Java 示例程序。它还有供人使用的本地终端、远程会话和 AI 助手。按目前的使用频率，先用它替代依赖截图和点击的步骤，最容易判断实际收益。

| 如果最在意的是 | 优先试用 | 还要验证什么 |
| --- | --- | --- |
| 锁屏后让本机 Codex 或 Claude Code 上传并运行程序 | **Motty** 的独立 stdio MCP 服务 | 目标电脑锁屏后的凭据、休眠策略、客户端审批和故障恢复 |
| 登录凭据只由软件管理 | 评估 **Motty** 的代连能力和 **Termlet** 的独立 AI 身份 | 验证助手的本地 Shell 和文件工具是否也被隔离，撤销权限对已有会话是否生效 |
| 保留现有 Termius 使用习惯 | 人继续用 Termius，助手通过受控服务调用 **OpenSSH** 或 **mcp-ssh-manager** | 需要独立配置可用的 SSH 身份和主机指纹，不能假设能读取 Termius 的私钥 |
| 在一个窗口里问 AI、用技能、改数据库 | **uniTerm** | 桌面应用常驻是否可接受，选定审批策略后能否完成锁屏任务 |
| 把成功对话整理成教程 | **Chaterm** 的对话总结，或 uniTerm 的技能保存 | 手动命令、文件动作是否齐全，再次执行前能否检查环境和失败条件 |
| 笔记本睡眠后云端仍要继续 | 常在线执行机运行受控脚本或 **Ansible**，需要任务界面时评估 **Semaphore UI** | 云端调用方的接入能力、内网路由、制品来源、身份和授权 |

本次样本中，尚未确认有单一开源产品同时覆盖三端本地与远程操作、桌面应用退出后的无人值守、按主机和操作限制权限，以及从人机混合历史生成可验证、可恢复的流程。数据库接受独立使用时，现有工具组合值得先试。**最有开发价值的部分是把一次成功操作变成自己和 AI 都能可靠复用的操作手册。**

## 2. 两款产品的实测

### 方法与边界

在 Linux x86-64 云环境里，以普通用户启动临时 OpenSSH 服务，仅监听回环地址，使用一次性密钥和预置的测试主机指纹。测试程序通过标准输入输出发送 MCP 的 `initialize`、`tools/list` 和 `tools/call`，协商版本为 `2025-06-18`。客户端和 SSH 目标在同一台机器的不同目录，实际经过 SSH 与 SFTP 协议。测试进程不使用显示器、桌面会话、真实服务器或个人凭据。

- **Motty v0.4.86** 使用官方 Linux amd64 发布包，通过 GitHub 发布页提供的 SHA-256 校验。参照上游测试构造临时主机清单，给一台测试主机授权，另一台保持不可见。用独立的 SSH Agent 提供测试身份。此方法从“已完成主机配置”开始验证。[发布包](https://github.com/t8y2/motty/releases/tag/v0.4.86) · [上游测试](https://github.com/t8y2/motty/blob/v0.4.86/internal/workbench/agent_mcp_test.go)
- **mcp-ssh-manager v4.4.11** 使用发布标签对应的源代码和锁文件，在 Node.js 24 下安装运行依赖，直接启动 `src/index.js`。对同一 SSH 目标配置不同权限的测试别名。[发布版本](https://github.com/bvisible/mcp-ssh-manager/releases/tag/v4.4.11) · [工具实现](https://github.com/bvisible/mcp-ssh-manager/blob/v4.4.11/src/index.js#L765)

| 检查 | Motty | mcp-ssh-manager |
| --- | --- | --- |
| 无窗口启动与执行 | `motty mcp-serve` 启动，`terminal_exec` 返回 Linux 和退出码 0 | stdio 启动，`ssh_execute` 返回 Linux 和退出码 0 |
| 分别写入标准输出、标准错误并退出 7 | `structuredContent` 分开返回两段输出及 `exit_code=7` | 文本内容中的 JSON 分开返回两段输出、`code=7`、`success=false` |
| 上传 1 MiB 二进制文件，远端算 SHA-256，再下载逐字节比较 | 通过 | 通过 |
| 限权后尝试上传 | 观察模式未列出上传工具。开启传输后，指定本地目录之外的文件被拒绝 | `readonly` 和 `restricted` 两种模式都拒绝了上传，目标文件未创建 |
| 缩减到四个工具，上传并启动 Python 和 Java 示例 | `.pyz` 输出 `zt-ok-1.0`，可执行 JAR 输出 `jar-ok-1.0`，两个后台任务均完成且退出码为 0 | 未做此项 |

**结果判定。** 远端退出码为 7 时，两个服务都返回了 `isError=false`。业务判断必须继续读取实际退出码和验收信号。Motty 的可读文本会合并输出，自动化应优先取结构化字段。提交后台任务得到 ID 后，还要查询最终状态。

**上下文开销。** 在同一个 Motty 测试配置下，限定主机并开放传输时列出 19 个工具。只保留 `list_hosts`、`sftp_upload`、`terminal_start`、`terminal_poll` 后，仍能完成两个示例。按紧凑 UTF-8 JSON 计算，`tools/list` 返回的工具数组从 14,095 字节降至 3,331 字节。文件本身由 SFTP 传递。客户端可能延迟加载或缓存工具，实际 token 节省比例仍要用同一模型对照测量。

**实测尚未覆盖**真实锁屏、系统密钥库自动上锁、应用首次配置、Codex 与 Claude Code 客户端端到端调用、跨网络连接、macOS、Windows 和数据库编辑。Python 与 Java 示例程序打印版本后退出，仅用于验证通用传输和执行能力。服务常驻、流量切换、健康检查和回滚由项目自行验证。

## 3. 开源产品对比

表中“外部调用”专指其他助手能使用该产品提供的工具。终端内部能调用别的 MCP 服务，只能说明它具备客户端能力。下表除第 2 节标明的实测项外，依据项目文档和代码判断。版本标签或提交链接用于复核，开发分支的功能可能晚于已安装版本。

| 候选与许可证 | 人工操作及内置 AI | 外部调用与限制 | 复用判断 |
| --- | --- | --- | --- |
| [Motty v0.4.86](https://github.com/t8y2/motty/blob/v0.4.86/README.md) · Apache-2.0 | 三端本地终端、SSH、SFTP、命令片段和会话录制，Ask 解释，Agent 操作 | 独立 stdio 服务使用已授权 SSH 主机。传输要求完整访问级别和允许的本地目录 | 首选试点。借鉴独立会话、后台任务、工具筛选和结构化结果。手册编排与数据库另配 |
| [uniTerm v2.2.1](https://github.com/ys-ll/uniterm/blob/v2.2.1/README_zh-CN.md) · Apache-2.0 | 三端本地与远程终端，可配模型，可保存技能，MySQL 和 PostgreSQL 支持表格增删改 | 桌面端提供 HTTP MCP，可开后台 SSH、执行与传文件。服务端构建关闭该端点 | 功能覆盖面最贴近完整设想，适合接受桌面常驻的用户 |
| [Termlet v0.3.9](https://github.com/termlet/termlet/blob/v0.3.9/README.md) · AGPL-3.0-or-later | 三端终端，SFTP、录制、命令历史、Docker 工具 | CLI 与 stdio MCP 可按需后台启动，支持为 AI 单设身份。应用锁和交互验证影响无人值守 | 借鉴按主机授权、独立凭据、明确错误码与操作审计 |
| [XenTerm](https://github.com/ixbaicn/XenTerm/blob/e223dc8b3354df4648058cb82e0066b9b816cb11/README.md#cli-and-mcp) · MIT | 三端本地与 SSH 终端、SFTP、片段 | 共享核心支持 CLI、stdio MCP、独立无头构建和可选远程 HTTP。自动化二进制需单独准备 | 若计划开发，优先研究这一架构。内置模型与手册能力需另配 |
| [Chaterm](https://github.com/chaterm/Chaterm/blob/ac8113ee626fb52022f5889a58ae8233843e19c7/README.md) · GPL-3.0 | AI 运维、知识库、对话转技能、数据库查询与行编辑 | 桌面主进程提供外部 MCP。审阅版本注册了列目标、执行命令、刷新目标三个工具，未见二进制上传工具 | 重点借鉴从已完成对话提炼技能的交互 |
| [aiopsterm](https://github.com/TangGee/aiopsterm/blob/a9fc4ae853597300b8c33555b9b35c14fda88b41/README.md) · Apache-2.0 | 三端终端、主机助手、数据库和 SQL 辅助 | 将主机、AI 会话、数据库拆成三个 MCP 服务，依赖应用的本地通信接口。数据库读取默认关闭 | 借鉴按用途开放工具，控制上下文大小和数据库权限 |
| [OxideTerm](https://github.com/AnalyseDeCircuit/oxideterm/blob/8e18d170661dc72b08fa0b0c1a0a1b8658860e9e/README.md) · GPL-3.0-only | 三端本地 Shell、SSH、SFTP、AI、Agent Skills | 外部 MCP 桥接到运行中的 OxideTerm | 借鉴终端上下文、技能与可撤销的工具分组授权 |
| [Electerm](https://github.com/electerm/electerm/blob/9cf840f48677d1c34c5763eb3f880dca0b2ace79/README.md) · MIT | 三端终端、SFTP、模型配置、解释选区与 Agent 模式 | MCP 组件通过 Electron 与主应用通信。可用命令行启动，设置应用密码时仍需解锁 | 适合保留桌面应用并由外部助手控制的工作方式 |
| [mcp-ssh-manager v4.4.11](https://github.com/bvisible/mcp-ssh-manager/blob/v4.4.11/README.md) · MIT | 可选管理界面，有预置运维技能、部署和数据库查询工具 | 独立 stdio，支持 SSH、SFTP、长任务和审批。受限模式下上传有约束 | 保留 Termius 时的优先备选，需单独管理 SSH 身份和写权限 |

### 几个会改变选择的细节

**锁屏后能否继续，取决于执行程序、凭据和审批。** Motty 的 `mcp-serve` 自建 SSH 连接，遇到未知指纹或缺少可用凭据时会返回错误。文件传输要求完整访问级别和明确指定的本地目录，`--access` 只能收紧已有权限。stdio 子进程随客户端结束，持续运行的服务应交给远端服务管理器。Termlet 可以无窗口启动，但如果配置为系统锁屏时自动锁定应用，命令行会返回退出码 6。需要审批且窗口关闭时，操作会被拒绝。[Motty 入口](https://github.com/t8y2/motty/blob/v0.4.86/cmd/motty/mcp_serve.go#L18) · [访问级别](https://github.com/t8y2/motty/blob/v0.4.86/internal/workbench/agent_access.go#L124) · [凭据处理](https://github.com/t8y2/motty/blob/v0.4.86/internal/workbench/agent_mcp.go#L919) · [Termlet 应用锁](https://github.com/termlet/termlet/blob/v0.3.9/docs/guide.md#L1471) · [审批限制](https://github.com/termlet/termlet/blob/v0.3.9/docs/guide.md#L2022)

**uniTerm 的指南和实现有差异。** v2.2.1 中文指南写着每次传输都会弹窗，代码将上传按 `RiskWrite` 交给策略判断，选择“仅危险命令确认”时可不弹窗。服务端构建的 `StartMCP` 和 `EnsureMCPRunning` 会直接返回。因此应在所用版本实测审批行为，不能据此推断 Docker 版能独立提供 MCP。[指南](https://github.com/ys-ll/uniterm/blob/v2.2.1/docs/guide/zh/features/uniterm-mcp.md#L207) · [上传检查](https://github.com/ys-ll/uniterm/blob/v2.2.1/backend/ai/mcp/tools_file.go#L95) · [审批策略](https://github.com/ys-ll/uniterm/blob/v2.2.1/backend/ai/mcp/tools.go#L315) · [服务端入口](https://github.com/ys-ll/uniterm/blob/v2.2.1/app_mcp.go#L80)

**有命令行入口也可能需要桌面进程。** OxideTerm 的桥接要求先运行应用并开启外部控制，Electerm 的命令行启动仍涉及应用解锁。Chaterm 在主进程启动和释放 MCP 服务。aiopsterm 的“无界面 SSH”可以省去终端窗口，但外部助手仍经应用创建的本地接口访问。[OxideTerm 源码](https://github.com/AnalyseDeCircuit/oxideterm/blob/8e18d170661dc72b08fa0b0c1a0a1b8658860e9e/crates/oxideterm-cli/src/mcp.rs#L257) · [Electerm 指南](https://github.com/electerm/electerm/wiki/MCP-Widget-Usage-Guide) · [Chaterm 工具清单](https://github.com/chaterm/Chaterm/blob/ac8113ee626fb52022f5889a58ae8233843e19c7/src/main/services/external-mcp/server.ts#L121) · [aiopsterm 导出说明](https://github.com/TangGee/aiopsterm/blob/a9fc4ae853597300b8c33555b9b35c14fda88b41/docs/usage/settings/zh-CN/export-mcp.md)

**Termius 有社区桥接方案。** 例如 `dk23lhl/termius-mcp` 能访问已有会话、执行命令和跟踪原生上传，但该版本绑定 macOS Termius 9.38.1，依赖运行中的应用和内部调试接口，远端退出码也无法可靠获得。它能减少截图操作，可移植性和无人值守可靠性不足。本次未核实 Termius 官方所有版本的 MCP 支持状况。[项目自述与限制](https://github.com/dk23lhl/termius-mcp/blob/9d52a6513e3fd28da4ad0b49867ba002507c7ecd/README.md)

## 4. 按场景组合现有工具

### 先解决上传和执行

建议先在连接工具中为一台测试机配置专用 SSH 身份，让助手仅按别名调用。已有的 Termius 主机数据无需一次性迁移。

### 怎样判断助手能否接触凭据

本次实测用主机别名或 ID 发起操作，工具调用参数无需携带密码或私钥。Motty 使用临时 SSH Agent，mcp-ssh-manager 由服务端读取临时密钥文件。测试客户端与服务运行在同一系统账号下，尚未验证助手拥有本地 Shell 时的凭据隔离。

选型时要同时检查两个问题。

1. **模型能看到什么？** 检查首次连接、认证失败、上传和重试时发往模型的内容，以及日志和历史记录。Termlet 支持为 AI 单独指定登录身份，可降低复用个人管理员身份带来的风险。[Termlet 独立凭据](https://github.com/termlet/termlet/blob/v0.3.9/docs/guide.md#L1798)
2. **助手的工具能做什么？** 即使私钥本身不可导出，共享签名接口也可能让助手绕开应用授权自行登录。若本机 IDE 能访问这些资源，优先让独立账号或常驻执行机持有凭据，只向助手开放经授权的业务操作。把这一项列为采用方案前的验收条件。

### 本机与云端的接入方式

还要区分本地与远程命令。Motty 桌面能打开本地 Shell，实测的 `mcp-serve` 面向已授权的 SSH 主机。助手在本机执行构建和校验时可沿用 IDE 自带的 Shell。若希望本地命令也遵守同一套审批、记录和重试规则，这一层需要单独验证或补充。

| 调用位置 | 最短可行路径 | 容易忽略的条件 |
| --- | --- | --- |
| 本机 Codex CLI 或 Claude Code | 客户端拉起本机 stdio MCP 子进程，子进程连接服务器 | 客户端须有启动进程的权限，SSH 身份在锁屏时仍可用，且客户端自己的审批规则允许本次调用 |
| 没有桌面的 Linux 执行机 | 在执行机上运行 CLI、脚本或独立 MCP 服务，使用专属主机清单与身份 | Motty 需要预先准备主机资料。要原生支持无头配置，可进一步比较 XenTerm 或 mcp-ssh-manager |
| 云端助手，目标在个人内网 | 经授权的网络访问常驻执行机，由它获取制品并触发限定任务 | 先确认当前客户端和环境能访问该服务。远程 MCP 需验证身份与传输安全，云端路径需映射为执行机可读的制品 |

MCP 的 stdio 由客户端启动本地子进程，Streamable HTTP 则访问独立服务。XenTerm 的远程模式给出一种参考实现，需要另行准备受控配置目录、身份提供方和 HTTPS 反向代理。仅在客户端支持且网络允许时才适用。若目标只需要定期发布，部署系统提供的固定任务接口通常更容易限制权限。[MCP 传输规范](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/d1660be320f1427615b820956a82f85c8206d00c/docs/specification/2025-11-25/basic/transports.mdx) · [XenTerm 远程部署](https://github.com/ixbaicn/XenTerm/blob/e223dc8b3354df4648058cb82e0066b9b816cb11/docs/REMOTE_MCP.md)

### 再解决“上次是怎么做的”

| 用户想要的结果 | 已有实现 | 适合怎么用 |
| --- | --- | --- |
| 回看当时的操作 | 终端录制、历史、命令片段 | 复盘与挑选步骤，保留错误和修正之间的关系。录屏或历史本身缺少目标状态与重试条件 |
| 让 AI 下次按经验处理 | Chaterm 的 `/summary-to-skill` 可总结到指定消息。uniTerm 有 `save_skill` 和按任务匹配的技能 | 将成功条件、解释、注意事项和例外写进 `SKILL.md`，人工审阅后允许匹配调用。[Chaterm](https://github.com/chaterm/Chaterm/blob/ac8113ee626fb52022f5889a58ae8233843e19c7/src/renderer/src/views/components/AiTab/composables/useChatMessages.ts#L946) · [uniTerm](https://github.com/ys-ll/uniterm/blob/v2.2.1/docs/guide/zh/features/ai-assistant.md#L107) · [Agent Skills 规范](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx) |
| 在另一台机器重复部署 | Ansible Playbook 有顺序、条件、状态检查、失败处理和执行摘要 | 固定步骤交给模块或脚本。预演依赖模块支持，手写 Shell 仍需自行保证重复执行安全。Windows 控制端需 WSL 或独立 Linux 执行机。[执行模型](https://github.com/ansible/ansible-documentation/blob/65a1b5715a1a183ebc37366d1bd7e4db27e5812a/docs/docsite/rst/playbook_guide/playbooks_intro.rst) · [预演限制](https://github.com/ansible/ansible-documentation/blob/65a1b5715a1a183ebc37366d1bd7e4db27e5812a/docs/docsite/rst/playbook_guide/playbooks_checkmode.rst) · [控制端要求](https://github.com/ansible/ansible-documentation/blob/65a1b5715a1a183ebc37366d1bd7e4db27e5812a/docs/docsite/rst/installation_guide/intro_installation.rst) |
| 离开电脑后执行固定任务 | Semaphore UI（MIT）可管理 Ansible、Bash 和 PowerShell 任务模板与调度 | 当多人复用或需要定时运行时再引入，个人偶发操作先用现有 CLI 即可。[项目说明](https://github.com/semaphoreui/semaphore/blob/693b3dfa7fe7ed5eb4daca198088e49ec58823d7/README.md) |

建议把“教程”和“可执行步骤”放在同一份版本记录里。以安装 Docker 为例，AI 负责匹配目标、解释手册、补齐版本参数并说明差异。执行程序负责核对发行版、现有容器、软件包版本、授权范围和服务健康。发现新系统时给出需要调整的步骤，提交审核后形成新版本。这样既能边做边学，也能重现每次操作。

### 数据库先用成熟工具

独立方案首选 DBeaver Community（Apache-2.0）。它覆盖 MySQL、PostgreSQL、SSH 隧道和表格编辑，适合偶尔查看、手工修改与删除。倾向一个窗口时优先试 uniTerm，文档明确包含有主键结果的单元格编辑、暂存、保存、撤销和删行。若以后开放给助手，借鉴 aiopsterm，将只读查询与主机命令拆成独立权限，数据库账号本身也要限制写入。[DBeaver 功能与驱动](https://github.com/dbeaver/dbeaver/blob/16272345a27693b42fd7715e2267100058d488a2/README.md) · [行编辑说明](https://github.com/dbeaver/dbeaver/wiki/Data-Viewing-and-Editing) · [uniTerm 数据库指南](https://github.com/ys-ll/uniterm/blob/v2.2.1/docs/guide/zh/connections/databases.md#L72)

## 5. 怎么决定是否立项

### 第一轮试用

1. **只选一台 Linux 测试机。** 建立独立测试账号，核对主机指纹，准备专用上传目录、测试文件和检查脚本。先在 Motty 中完成一次人工登录和上传，记录手工步骤。
2. **验证桌面退出后的调用。** 为测试主机开启助手访问，在本机 Codex 和 Claude Code 中分别配置 stdio 服务。可执行文件填 Motty 的实际路径，参数从 `mcp-serve --host <测试主机ID> --access observe` 开始。关闭 Motty 窗口后检查可见目标，再按测试需要授权传输并限制工具和本地目录。
3. **在真实锁屏下复测。** 保持电脑唤醒，分别测试锁屏前已开始的任务、锁屏后新发起的任务。记录客户端审批、密钥签名、上传校验和任务状态。若必须解锁才能签名，可用具备独立受限身份的常驻执行机。
4. **核对传输与命令结果。** 上传测试文件，运行远端检查脚本，分别模拟摘要不符、脚本失败和网络断开。按[首版验收项 A1–A5、A9–A10](requirements.md#6-试点验收清单)记录结果，重点验证凭据隔离和撤权。对照原来使用 Computer Use 的任务用量和人工介入次数。

本机客户端的只读试用示例如下。假设 `motty` 已在可执行路径中，测试主机别名为 `orders-test`，且已在应用里核对指纹并授权。按使用的客户端选一行，重启或刷新客户端后请求“仅列出已授权主机”。以下为配置示例，实测使用的是独立 MCP 测试客户端。

```sh
codex mcp add motty-lab -- motty mcp-serve --host orders-test --access observe --allow-tool list_hosts
claude mcp add --transport stdio motty-lab -- motty mcp-serve --host orders-test --access observe --allow-tool list_hosts
```

**授权取舍。** Motty 的 `--allow-tool` 可以减少工具，但 `terminal_start` 仍能运行登录账号有权执行的任意命令。`--transfer-root` 限制的是本地文件传输目录。mcp-ssh-manager 的受限模式又会拒绝普通上传和部署。若需求是“只准发布这一份制品到这一个服务”，应把约束落实到独立账号、制品校验和受控发布程序上。[Motty 传输实现](https://github.com/t8y2/motty/blob/v0.4.86/internal/workbench/agent_transfers.go#L142) · [SSH Manager 部署限制](https://github.com/bvisible/mcp-ssh-manager/blob/v4.4.11/docs/DEPLOYMENT_GUIDE.md#L46)

### 立项条件

| 试用结果 | 决策 |
| --- | --- |
| 凭据隔离和撤权通过验收，锁屏上传和执行稳定，几份技能或脚本就够用 | 直接使用现有产品。仓库可只维护经审核的手册和项目脚本 |
| 连接和传输可靠，但仍要反复人工判断步骤、重试或恢复 | **优先做小型 zterminal 工具**，把操作记录整理成带版本的手册，提供预检、参数校验、执行、状态查询、取消、验收和恢复。CLI 与 MCP 共用同一套逻辑 |
| 主要障碍是睡眠、网络不通或凭据锁定 | 优先改变执行位置和身份管理方式。重做终端界面无法解决这些条件 |
| 三端都反复遇到当前终端无法提供的交互，现有插件或外部工具也补不上 | 再评估扩展或分支维护现有终端，最后决定是否自建桌面端 |

若进入开发阶段，第一条完整流程建议选“本地生成文件、上传、远程运行检查脚本、读取结果”。先证明同一操作能被人和助手调用、失败可定位、断线后可查状态，再扩展 Docker 手册。仓库当前采用 MIT 许可证。直接调用独立工具、参考设计、复制源码或分发修改版的义务不同，复用源码前按具体版本核对 LICENSE、NOTICE 与第三方依赖。
