# zterminal 技术选型

2026-12-17 · 首版技术决策 · [产品需求](requirements.md) · [功能清单](features.md) · [开源方案与实测结果](research.md) · [系统架构](architecture.md)

## 1. 首版决策

**核心和独立后台服务采用 Rust，桌面端采用 Tauri 2 + TypeScript + React，终端显示采用 xterm.js。** 从首版起提供 CLI 和 MCP 服务，让维护者、Codex、Claude Code 和其他 AI IDE 共用主机配置、授权规则和任务记录。

这套方案优先解决两个场景。人坐在电脑前时，可以在同一窗口操作终端、传文件、向 AI 提问。人离开并锁屏后，只要机器保持唤醒、后台服务可用且授权有效，助手就能继续操作指定主机。关闭桌面应用后，后台服务仍可独立运行。

核心语言、桌面框架和无头架构已确定。下文的具体依赖是首选方案，版本和平台兼容性在原型阶段确认。前期实测对象为 Motty 和 mcp-ssh-manager，zterminal 自身的性能与安全验收尚待开展。

## 2. 为什么桌面 UI 选择 TypeScript

两个方案都使用相同的 Rust 后台。差异集中在桌面交互、终端渲染和维护成本。

| 维度 | Tauri 2 + React + TypeScript | Rust + GPUI |
| --- | --- | --- |
| 终端 | xterm.js 处理终端控制序列、字符网格、渲染和选区，需对接 Rust 字节流 | 可复用 alacritty_terminal 的模拟核心，需在 GPUI 中适配渲染、输入法、选区与滚动 |
| AI 和文件界面 | 可组合 Markdown、代码高亮、差异查看、目录树和分屏组件 | GPUI Component 提供原生组件，复杂会话和编辑交互需要更多定制 |
| 数据库表格 | 可复用虚拟滚动、单元格编辑和 SQL 编辑器生态 | 可直接控制绘制和数据布局，批量编辑与键盘交互需要更多适配 |
| 性能 | 需要控制 WebView 内存、跨进程数据复制和渲染频率 | 可直接控制 GPU 绘制和内存分配，适合精细优化大量并发终端 |
| 跨平台 | 需覆盖 Windows WebView2、macOS WKWebView 和 Linux WebKitGTK 的行为差异 | 需覆盖不同平台的图形后端、字体、窗口及输入系统 |
| 维护 | 两种语言、两套构建工具，需维护 Rust 与 TypeScript 的接口类型 | 统一 Rust 工具链，可共享更多类型，仍需维护桌面与独立服务之间的协议 |
| 凭据安全 | 限制 WebView 权限、脚本来源和可调用的桌面命令 | 减少 WebView 相关风险。两种方案都要由后台验证调用方和授权范围 |

对于个人低频运维，首版更需要可靠的中文输入、终端兼容性和快速迭代的 AI 交互。React 组件生态与 xterm.js 可以减少这部分适配工作。桌面退出后，CLI 和 MCP 的执行路径相同，UI 语言对这类任务的资源消耗影响很小。

### 决策时的加权比较

每项满分 10 分。权重反映当前需求，分数是选型时的工程估计。性能和安全两项尤其需要实测，凭据隔离必须单独通过验收。

| 维度 | 权重 | TypeScript + Tauri | Rust + GPUI |
| --- | ---: | ---: | ---: |
| 开发效率 | 20% | 9 | 6 |
| 终端功能实现 | 15% | 9 | 7 |
| UI 组件与交互 | 15% | 10 | 7 |
| 性能与内存优化空间 | 15% | 7 | 10 |
| AI 界面开发 | 10% | 10 | 7 |
| 跨平台适配 | 10% | 8 | 7 |
| 长期维护 | 5% | 8 | 8 |
| 安全性 | 5% | 8 | 9 |
| 未来扩展 | 5% | 9 | 8 |
| **加权总分** | **100%** | **8.75** | **7.45** |

如果实际使用转向大量并发终端，且持续输出下的输入延迟或内存在优化后仍超出可接受范围，再用相同硬件、终端尺寸、字体和日志负载对比 GPUI 原型。独立服务接口允许替换桌面渲染层。

相关项目见 [Tauri](https://github.com/tauri-apps/tauri)、[xterm.js](https://github.com/xtermjs/xterm.js)、[GPUI](https://github.com/zed-industries/gpui)、[GPUI Kit 中的 GPUI Component](https://github.com/longbridge/gpui-kit) 和 [alacritty_terminal](https://github.com/alacritty/alacritty/tree/master/alacritty_terminal)。

## 3. 模块与技术栈

| 模块 | 首选技术 | 责任与边界 |
| --- | --- | --- |
| 核心与后台服务 | Rust、Cargo Workspace、Tokio | 管理连接、授权、任务状态、并发、超时与取消，可单独构建和启动 |
| 桌面外壳 | Tauri 2 | 管理窗口、系统集成和受限的前端调用，转发后台事件 |
| 桌面界面 | TypeScript、React、Vite、Tailwind CSS、shadcn/ui | 主机树、标签页、分屏、传输进度、审批与会话界面 |
| 界面状态 | Zustand | 维护选择、布局与界面缓存。重新连接后从后台获取任务的实际状态 |
| 交互终端 | `@xterm/xterm`、`portable-pty` | xterm.js 负责显示与输入，本地 PTY 和远程 SSH 终端通道由 Rust 管理 |
| 远程连接与文件 | `russh`、`russh-sftp` | SSH 身份认证、指纹校验、执行通道、流式传输和文件校验 |
| 命令行与 MCP | `clap`、`rmcp` | CLI 提供可供脚本解析的结果。MCP 优先使用 stdio，按权限暴露工具 |
| 本机进程通信 | Unix Domain Socket、Windows Named Pipe | 前者用于 Linux 和 macOS，后者用于 Windows。验证对端身份并限制端点访问权限 |
| 凭据管理 | `ring`、`zeroize` 和本地私有密钥文件。Unix 目录权限和 Windows ACL。Linux 旧版服务单独保留 `secret-service` | 独立服务与个人桌面分区，助手账号无法读取服务密钥。完整目录按凭据保护 |
| 本地持久化与日志 | SQLite、SQLx、`tracing` | 保存主机元数据、凭据引用、任务与审计记录。诊断日志使用脱敏字段 |
| 模型接入（P1） | `reqwest`、按提供方协议解析 SSE 等流式响应 | 由 Rust 管理模型配置、上下文筛选与工具调用，React 展示增量回复和操作计划 |
| 操作手册（P1） | Markdown、YAML、受控脚本或 Ansible Playbook | 保存步骤说明、参数、前置条件、验证与恢复规则，按审核版本运行 |
| 数据库（P2） | SQLx 的 MySQL、PostgreSQL 驱动，React 表格组件 | 三端打包版已接入。Rust 负责连接、事务、写入授权和文件操作 |

**Build 34 平台接口。** `crates/platform` 统一 Windows 文件身份、重解析点检查和 ACL。`winsafe 0.0.29`、`windows-permissions 0.2.4` 和 `winapi-util` 提供安全接口。`interprocess 2.4.11` 用于 Windows 本机命名管道，`rpassword 7.5.5` 用于维护控制台关闭回显。Windows 交叉构建将 libssh2 依赖的 OpenSSL 一并编译，桌面外置 WebView2 加载器。Linux 桌面使用 GTK 3、WebKitGTK 4.1。三端个人主机和终端 AI 共用原生桥。Windows 用 PowerShell 与 PSReadLine，Linux 用 Bash，Mac 用 zsh。窗口外的受管任务由单独账号下的独立服务执行。

**P0.1 验证范围。** Linux 的受控入口用 [listenfd 1.0.2](https://crates.io/crates/listenfd)（Apache-2.0）接收匿名套接字，`rustix` 检查对端。终端实验使用 [portable-pty 0.9.0](https://crates.io/crates/portable-pty)（MIT）、xterm.js 6 和 Bash。[playwright-core 1.66.0](https://www.npmjs.com/package/playwright-core)（Apache-2.0）驱动开发机已有的 Chromium，仅用于实验和测试。生产桌面不引入浏览器控制依赖。Linux 的实验结果尚不能代表其他平台的 PTY、授信方式或 WebView 行为。

**SSH 认证。** 无头后台和三端桌面共用 [russh 0.66.2](https://crates.io/crates/russh/0.66.2)（Apache-2.0），关闭默认特性，使用 `ring` 后端和 `kex-dh`。优先协商 Curve25519，也能与仅提供 `diffie-hellman-group14-sha256` 的 OpenSSH 服务握手。未开启旧式 SHA-1 密钥交换。`kex-dh` 引入 [num-bigint 0.5.1](https://crates.io/crates/num-bigint/0.5.1)（MIT 或 Apache-2.0）。凭据库使用 [ring 0.17.14](https://crates.io/crates/ring/0.17.14)（Apache-2.0 与 ISC）和 [zeroize 1.9.2](https://crates.io/crates/zeroize/1.9.2)（Apache-2.0 或 MIT）。回环测试控制器用 [command-fds 0.3.4](https://crates.io/crates/command-fds/0.3.4)（Apache-2.0）传入私有通道。

**三端终端模型客户端。** [reqwest 0.12.28](https://crates.io/crates/reqwest/0.12.28) 使用 MIT 或 Apache-2.0 许可。打包版通过 Rust 的 JSON 客户端与 rustls 访问模型列表和三种非流式对话接口，Linux 桌面测试用回环服务验证请求。模型客户端和 SSH 凭据读取分开，没有执行工具。后续再验证流式输出和只读上下文授权。

**个人 SSH 兼容连接。** [ssh2 0.9.7](https://crates.io/crates/ssh2/0.9.7) 和 [libssh2-sys 0.3.4](https://crates.io/crates/libssh2-sys/0.3.4) 使用 MIT 或 Apache-2.0 许可，绑定的 libssh2 使用 BSD 风格许可。构建时编入 OpenSSL 3.6.3（Apache-2.0）。仅用于 macOS 桌面 SSH 和 Linux 桌面测试。增加 NIST ECDH 密钥交换，限制主机签名算法为 Ed25519、ECDSA 和 RSA-SHA2，限制对称加密为 AES-GCM、AES-CTR，MAC 为 SHA-2。主机私钥和密码不落地为明文。默认 SSH、SFTP 和 Linux 服务仍走 russh。源码构建需要 C 编译器、Perl 与 make。

Linux 旧版 `--owner-service` 使用 [secret-service 6.0.0](https://crates.io/crates/secret-service/6.0.0)（MIT 或 Apache-2.0）经 D-Bus 与系统密钥库建立 DH 加密会话，用 [tempfile 3.27.0](https://crates.io/crates/tempfile/3.27.0)（MIT 或 Apache-2.0）在同目录替换快照。桌面原生窗口使用 [gtk 0.19.0](https://crates.io/crates/gtk/0.19.0)（MIT），与 Tauri 的 Linux GTK 3 依赖一致。已在隔离容器验证 GNOME Keyring 48、OpenSSH 10.0p2 的 Ed25519 和密码认证。SSH 证书、加密私钥、Agent 和其他平台的原生密钥库仍待验证。

Linux、Windows 无头服务使用 [russh-sftp 4.0.0](https://crates.io/crates/russh-sftp/4.0.0)（Apache-2.0）。本机使用 Tokio 文件流、`tempfile` 匿名文件和 `ring` 的 ChaCha20-Poly1305 分块暂存，逐份生成临时密钥。远端通过 SFTP 写入独占临时文件，续传比对已有前缀，完整读回校验后用 SFTP v3 标准重命名发布。在 OpenSSH 上验证了已有文件不会被覆盖。

**P0.3 桌面联调。** 三端本地终端共用 portable-pty 与 xterm.js。本地 Shell 直接启动。macOS 使用 zsh 自带的 ZLE 重绘钩子和 `region_highlight` 着色。Linux 的 Bash 5 集成通过提示符标记界定输入范围，xterm.js 装饰 API 负责语法着色。macOS 复用 russh 与 russh-sftp，使用 AppKit 的 NSSecureTextField 和 NSOpenPanel 接收密码或导入私钥及用户证书。Build 8 使用 ring 的 AES-256-GCM 加密保存主机、登录信息与模型配置。[rustix 1.1.6](https://crates.io/crates/rustix/1.1.6)（可选 MIT 或 Apache-2.0）提供用户身份核验和相对目录描述符的文件操作。Linux 继续使用 GTK 确认 SSH 目标和历史授权，桌面端用 ring 的 AES-256-GCM 和 tempfile 的原子替换保存筛选后的本机历史，独立于凭据服务与演示数据。

**Linux 受管远程连接。** 打包版沿用 xterm.js 6、FitAddon、portable-pty 0.9 和 russh。终端视图按需加载。桌面账号持有本地 PTY，认证服务持有真实 SSH 连接，双向流量通过有界队列传递。文件标签通过 russh-sftp 的分批目录请求浏览远端，复用无头传输引擎。交互终端和文件通道只对维护者开放，助手只能在授权范围内读取受限日志或运行独立任务。

Linux 维护者 CLI 和桌面共用 `zterminal_ipc::tasks::review_file` 对本地副本进行分块校验。桌面用 GTK 选择文件并展示原生权限确认窗口，文件内容和本地路径留在 Rust 进程中。授权以助手账号 UID 为准，桌面只展示候选账号名。

下载端直接使用锁文件中的 [sha2 0.11.3](https://crates.io/crates/sha2/0.11.3)（MIT 或 Apache-2.0），在 Linux 客户端独立核对服务已验证的 SHA-256。`O_TMPFILE` 和 `linkat` 让客户端在校验完成后才发布本地文件。该路径需要相应文件系统支持。审计归档沿用系统密钥库保护的主密钥和加密快照索引，按序号分段保留。

离线数据库原型使用 [sql.js 1.17.0](https://github.com/sql-js/sql.js)（MIT）的 WebAssembly 浏览器构建。查询在独立 Web Worker 中访问内存示例库。单文件 HTML 内嵌 Worker 和引擎，桌面包从应用同源资源加载 Worker。两种构建都包含许可声明。示例查询使用 SQLite 语义。

[桌面真实数据库工作区](database.md)使用 [SQLx 0.8.6](https://crates.io/crates/sqlx/0.8.6)（MIT 或 Apache-2.0）的 PostgreSQL 和 MySQL 驱动，基于 Tokio 和 rustls，采用文本协议保留精度。使用 [csv 1.4](https://crates.io/crates/csv/1.4.0)（Unlicense 或 MIT）处理 CSV。逻辑备份及恢复依赖本机的 PostgreSQL 或 MySQL 官方命令行工具。安装包不分发这些客户端。

依赖核对入口包括 [russh](https://github.com/Eugeny/russh)、[russh-sftp](https://github.com/AspectUnk/russh-sftp)、[portable-pty](https://github.com/wezterm/wezterm/tree/main/pty)、[MCP 官方 Rust SDK](https://github.com/modelcontextprotocol/rust-sdk)、[keyring](https://github.com/open-source-cooperative/keyring-rs) 和 [SQLx](https://github.com/transact-rs/sqlx)。

## 4. 进程边界与数据流

```mermaid
flowchart TB
    subgraph Desktop["桌面应用"]
        UI["React + TypeScript + xterm.js"] <--> Bridge["Tauri 2 · Rust"]
    end
    Agent["Codex / Claude Code"] <-->|stdio| MCP["MCP 服务"]
    Bridge <--> IPC["本机进程通信"]
    CLI["CLI"] <--> IPC
    MCP <--> IPC
    subgraph Service["独立 Rust 后台服务"]
        Gate["身份验证与操作授权"] --> Tasks["任务与会话管理"]
        AI["内置 AI 提出的操作"] --> Gate
        Tasks --> Local["本地 Shell / PTY"]
        Tasks --> Remote["SSH / SFTP"]
        Tasks --> Store["任务状态与审计"]
        Remote --> Vault["凭据库 / SSH Agent"]
    end
    IPC <--> Gate
    Remote <--> Host["目标服务器"]
```

Tauri 的 Rust 进程负责桌面桥接，独立后台服务持有任务和连接。桌面端、CLI 和 MCP 均通过同一套带版本的接口提交请求。以 Rust 数据结构定义请求、事件和错误，在构建时生成或校验 TypeScript 类型。无头构建应能在未安装图形运行库和 Node.js 的 Linux 环境中运行。

### 手动终端与自动化任务

[使用场景](features.md#使用场景)共用相同的命令、文件和任务接口。部署沿用本地 Shell、SFTP 和 SSH 执行通道，项目脚本负责运行环境检查、启动、健康检查和回退。环境诊断复用获准的只读命令，命令与 SQL 问答共用对话入口。AI 和手册提交的操作都经过后台的授权检查。

- **人工操作。** 本地 PTY 或 SSH 交互通道与 xterm.js 双向传递字节和窗口尺寸。按批次传送输出，用有界缓冲和背压应对大日志。终端数据直接交给 xterm.js，避免每个字符触发 React 更新。
- **助手执行。** 默认在独立的非交互通道运行本地或远程命令，显式传入目标和工作目录。分别返回标准输出、标准错误、退出码和超时状态。即便 MCP 调用成功，远端退出码为 7 仍表示命令失败。
- **文件传输。** 助手提交路径或制品引用，Rust 服务在授权范围内读取并传输文件。进度、字节数和摘要进入任务记录，文件内容无需进入模型上下文。
- **长任务。** 后台返回任务 ID，客户端用游标增量读取输出，重新打开窗口后可以继续查询。断连后按任务 ID 查询原任务，结果未知时不自动重跑命令。

### 凭据与权限

以“把配置文件上传到 `orders-test`”为例，助手从授权列表取得稳定主机 ID 和操作范围，只提交它们、请求编号及本地文件名。维护者预先批准目标路径、长度和摘要。后台校验调用方、内容与授权后再使用绑定的凭据连接。更换凭据会撤销原批准。

1. **存储。** 应用专属数据目录保存连接信息、证书和加密凭据库。三端个人桌面与无头服务分别使用应用私有目录内的随机密钥文件，重启后无需输入本机密码。完整目录必须与凭据同等保护。模型、工具返回、日志和手册中不得出现密码、私钥或解密密钥。
2. **隔离。** 独立进程仍可能与助手共享操作系统权限。若助手能运行本地 Shell，认证服务应使用独立受限身份或执行机。将本地 Shell 限定在调用者获准的身份下，禁止继承凭据服务的文件权限和签名接口。
3. **授权。** 按调用方、主机、操作和有效期检查请求。查看日志、上传文件与执行命令分别授权。复用 SSH 连接时重新检查权限，撤权后拒绝后续操作。远端账号需要匹配实际操作权限。
4. **界面与模型。** 收紧 Tauri 窗口可用的命令和文件访问范围。远程输出、文件和模型回复按不可信内容渲染，禁止内容直接触发本地操作。密码或二次验证由用户在可信入口完成。
5. **锁屏与云端。** 凭据已锁定时返回需要本人验证的状态。电脑休眠或关机期间若需继续执行，使用常在线执行机。云端助手访问内网还要单独解决网络可达性、请求认证和制品传递。

## 5. 原型验证顺序

先用本地 Shell 生成测试文件，通过 SFTP 上传到 Linux 测试机，再通过 SSH 运行已有的检查脚本并读取结果。随后在三个桌面系统复测。下表编号对应 [需求验收清单](requirements.md#6-试点验收清单)。

| 阶段 | 验证内容 | 通过条件 |
| --- | --- | --- |
| P0 · 无头执行 | CLI 与 MCP 使用同一主机别名上传文件、运行检查脚本。模拟断线、错误指纹、越权、校验失败和非零退出码 | A2–A5。桌面退出后可查询任务，校验失败保留原文件，越权被拒绝，命令失败可识别，断线不自动重跑 |
| P0 · 凭据隔离 | 使用一次性凭据验证锁屏、凭据库锁定、轮换、分权和撤权。单独检查没有桌面密钥库的 Linux 环境 | A9–A10。助手无法读取秘密或直接使用签名接口，旧会话遵守撤权结果 |
| P0 · 桌面终端 | Linux、macOS、Windows 上测试中文输入法、宽字符、复制粘贴、缩放、分屏、Vim、tmux 和持续日志 | A1–A2。输入与输出对应正确会话。记录输入延迟、吞吐、CPU、内存和关闭窗口后的后台占用 |
| P1 · 内置 AI 与手册 | 比较解释、诊断和执行的权限，复用一次 Docker 安装手册 | A6–A7。解释不执行，已满足条件时跳过变更，环境不兼容时停止 |
| P2 · 数据库 | 在 MySQL 与 PostgreSQL 测试库验证编辑、撤销、删除和并发冲突 | A8。默认只读，变更预览与实际影响一致 |
| P2 · 跨设备操作 | 从个人电脑向常在线执行机提交任务和文件，电脑休眠后再查询。分别尝试有效、过期和重复的审批 | C22–C23。任务在指定机器完成，结果可取回。仅匹配原任务的有效批准生效一次 |
