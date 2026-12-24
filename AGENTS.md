# zterminal 开发指南

本文件适用于整个仓库。项目文档用中文，代码标识符沿用英文。先根据任务查看对应资料，修改范围以本次需求为准。

## 从哪里开始

- [README](README.md) 说明当前能运行的内容、依赖和启动方法。个人 MCP 的登记流程见 [Build 37](docs/build37.md)，Mac 应用定位和验收见 [Build 38](docs/build38.md)，终端脚本与 MCP 状态约定见 [Build 39](docs/build39.md)。
- [系统架构](docs/architecture.md) 定义进程、信任边界、依赖和开发顺序。
- [功能清单](docs/features.md) 中 C01–C23 代表开发项，S01–S12 是使用场景。[需求文档](docs/requirements.md#6-试点验收清单)中的 A1–A10 是验收依据。旧 F 编号见[对照表](docs/feature-reuse.md)。
- [技术选型](docs/tech-stack.md) 区分确定的架构和待验证的依赖。引入第三方实现前核对版本、许可与平台支持。

## 改动放在哪里

| 改动 | 入口 |
| --- | --- |
| 本机协议、请求与返回类型 | `crates/protocol`。先定义合法输入、错误与兼容策略，补协议测试 |
| 授权、任务与手册规则 | `crates/core`。保持可独立测试，外部能力由接口注入 |
| 本机 IPC、消息边界、超时 | `crates/ipc`。只依赖协议类型，不反向依赖后台或桌面 |
| SSH 传输 | `crates/ssh` 负责共用的握手、指纹验证和 PTY。三端的个人 SSH 与文件传送共用 `apps/desktop/src-tauri/src/terminal/quick/` 中的加密主机记录。三端在应用私有目录内保存随机密钥和加密文件，不使用钥匙串。缺失密钥时禁止覆盖已有密文。密码、私钥、证书与本地路径只在原生侧处理，不能交给 WebView 或助手 |
| 本地及 SSH 共用的 Bash 集成、Windows 的 PowerShell 集成 | `crates/shell`。只接收固定长度的会话标记。真实终端桥和本机记录在 `apps/desktop/src-tauri/src/terminal`，不记录逐键输入 |
| 本机安全与文件接口 | `crates/platform` 的 Unix 私有目录和 Windows SID、ACL、文件身份与路径检查。禁止将显示名用作可信的系统身份，拒绝重解析点与意外覆盖 |
| 后台启动、运行时资源与适配器 | `apps/daemon`。在这里装配核心与实际 I/O |
| 执行机配对 | `apps/bridge` 负责配对、代理和 SSH 强制命令。`crates/protocol/src/executor.rs` 限定可传的任务类型，`crates/ipc/src/executor.rs` 校验消息与文件边界。禁止网络转发本机套接字、管理请求、登录凭据或调用方自报的 UID 或 SID |
| CLI、MCP | `apps/cli`、`apps/mcp`。受管任务复用 IPC，个人模式只向相邻桌面原生进程发送单次管道请求。MCP 的 stdout 仅写协议 |
| 桌面桥与前端 | `apps/desktop/src-tauri` 和 `apps/desktop/src`。显式登记 Tauri 命令，前端只维护交互与呈现 |
| 数据库工作区 | `apps/desktop/src/database` 和 `apps/desktop/src-tauri/src/database`。仅打包的 macOS、Linux 和 Windows 主窗口可操作真实库。密码、文件路径、写入授权和事务由 Rust 处理。查询文本和结果不进入助手或日志。真实写入测试仅用 `bash tests/desktop-databases.sh` 创建的临时数据库，见[操作说明](docs/database.md) |
| UI 原型 | `apps/desktop/src/preview` 使用内存示例，保持单文件版可离线运行。评审阶段不接入真实命令、文件传输、凭据或模型 |
| 跨进程测试 | `tests`。隔离运行目录，清理本次测试创建的进程和数据 |
| Linux 开发实验 | `scripts/discovery-lab.mjs` 只装入虚构主机。`apps/desktop/lab` 与 `apps/daemon/examples/pty_probe.rs` 验证本地 PTY。`apps/daemon/tests/ssh.rs` 验证回环 SSH 认证。`tests/openssh` 验证独立系统账号、密钥库和 OpenSSH。各实验保持独立入口 |

## 实现约定

1. 普通通道只允许只读状态查询。Linux 受控通道可按授权列出主机。独立任务通道只接受固定检查、指定诊断日志的受限快照、增量输出查询、已批准的上传和下载、双向续传、下载领取、取消、状态查询、作用域自检和受限手册计划。助手操作都要核验原 UID 或 SID 及有效授权。跨账号任务查看、维护者取消、审计查询与归档只走维护者通道。扩展业务操作时，先在后台验证真实调用方、目标与授权，补上拒绝路径。客户端自报的身份、同一用户的文件权限或一个按钮都不能代替后端授权。
   三端桌面另有同一系统账号的个人 MCP 模式，见 [Build 37](docs/build37.md)。仅打包主窗口经原生确认登记 IDE。新登记默认允许对现有和新增的所有已校验指纹的个人主机执行命令、上传与下载。不可要求逐台登记，不可自动信任未知指纹。Build 36 已有限制在明确升级前继续生效。原生进程逐次复核系统账号、登记配置、加密授权、主机版本及指纹。IDE 名称只用于配置匹配和展示，不代表系统身份。不得在普通、受管或跨机通道开放个人主机或任意命令。
2. 主机只向助手暴露获准的标识和操作。凭据、私钥、签名接口及解密密钥不进入命令行、助手环境、模型上下文、日志、错误、教程和测试快照。不要在仓库内保存真实主机配置。
3. 交互终端、自动化命令、SFTP 分开处理。受管模式的上传、下载、执行分别授权。核对下载内容后才允许领取，接收端只在私有目录内发布已校验的新文件。仅允许打包主窗口打开真实终端。启动时只打开一个本地 PTY，使用桌面身份，不弹确认。Linux SSH 连接仍需原生确认。个人主机首次信任由原生窗口确认，已绑定目标每次登录前重新比对指纹和配置版本。模型密钥只在原生侧处理。用户主动提问可附带本标签同一模型配置的近期对话和环境类别。打包版的自动诊断必须由用户显式开启、原生端核验配置版本、当前终端的用户提交触发。自动诊断仅允许经过筛选的命令摘要、类别与退出码，禁止自动发送终端原文。手动命令须由用户在当前标签主动触发解读。用户确认执行由自然语言提问生成且未经修改的建议后，可在当前窗格自动解读该次结果一次，不重复诊断。解读只发送筛选后的可见输出片段或手选文字（最多 80 行、6 KiB）与可用退出码。手动解读可在核验当前模型版本后附带同次提交的脱敏命令（最多 1 KiB），仅取该窗格匹配的可见回显，不从历史或按键重建。选区跨越本次结果时禁止关联命令。对于同次采纳的 AI 建议，允许在原生端核对模型版本后附带本次用户提问和原建议，禁止附带无关历史。拒绝疑似凭据及隐藏内容，解释不进入对话历史或可执行建议。用户在同一窗格主动追问时，可以附带最近 15 分钟内最多 3 次未改动 AI 建议的自动解读片段、关联问题和可用的脱敏短解读。使用与自动解读一致的筛选数据，不读取额外的终端原文。发送前可核对并移除，清空对话、切换模型或断线时丢弃。选区、手动命令、自动诊断和编辑过的脚本不加入。用户选择单次引用时只带核对的脱敏结论。两条路径互斥，原生端均须校验有效期、模型版本和敏感内容。见 [Build 41](docs/build41.md)。命令高亮不授予历史记录权限。SSH 交互与维护者文件流各有独立的系统身份校验通道。助手不得向用户正在输入的终端注入按键。传输文件正文不经过模型。拖入的本地路径留在原生进程，前端只接收短时单次标识。不可将 Shell 标记、回显或历史当成执行授权。
   多行建议只走桌面 `terminal_script`。原窗格展开核对后由用户明确执行，禁止拼成单行、粘入 PTY、隐式重试或切换目标。仅限本机和原个人 SSH 会话。运行前检查模型版本、主机版本、会话、解释器和目录索引。结果解读只取本次问题、筛选后的输出和退出码，修改后或输出被截断时不自动发送。
   Windows 本机文档只接受系统选择器返回的本地普通文件，历史版本仅保留在当前标签内存中。保存脚本不运行脚本。
4. 工具返回成功后仍检查命令退出码。断线或超时后先查原任务，不重放结果未知的变更。续传逐字节确认前缀，发布前持久化状态和审计事件。未确认清理或停止时禁止报告取消成功。日志和模型回复按不可信数据处理。
5. 具体软件的部署、检查和安装优先用通用命令、参数和手册组合。纯解释不使用执行工具。手册复用时重新验证目标、环境、版本与授权。
6. 保持无头构建独立。桌面在根 Workspace 之外，两个 Cargo.lock 和桌面的 package-lock.json 都随相应依赖修改维护。不要提交构建输出或生成的 Tauri schema。

## 验证改动

从仓库根目录运行与改动相关的检查。共享协议与 IPC 变更同时验证无头端和桌面端。

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --locked
node --test tests/status.test.mjs
```

进程测试使用根工作区的 debug 二进制，先构建再运行。桌面测试需要 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop test
npm --prefix apps/desktop run offline
npm --prefix apps/desktop run build
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --check
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
npm --prefix apps/desktop run tauri -- build --debug --no-bundle
```

涉及主机列表或本地终端时，在完成上述构建后，在隔离 Linux 环境使用系统 Chromium 验证。可设置 `CHROMIUM_PATH`。桌面 Rust 测试在有 /bin/zsh 的 Unix 环境使用临时主目录核对真实 zsh 启动和高亮。PTY 实验执行当前用户的真实 Bash，Vim 用例需 `/usr/bin/vim.tiny`。

```sh
npm --prefix apps/desktop run test:discovery
cargo build --locked -p zterminald --example pty_probe
npm --prefix apps/desktop run test:pty
```

在 Linux 上可用 `cargo test --locked -p zterminald --test ssh` 单独复核指纹变化、凭据锁定和轮换、撤权、二次认证、超时及 Shell 隔离。`--controlled-ssh` 实验只允许回环地址，凭据走单独的匿名二进制通道。

修改共享 SSH 握手或个人主机登录流程时，在装有桌面依赖和 Docker 的 Linux 开发机上运行 `bash tests/openssh/desktop.sh`。容器只用回环网络和一次性凭据，单独执行桌面测试默认跳过的 OpenSSH 用例。

修改 Linux 主机管理、认证、凭据、任务或传输时，在有 Docker 的隔离开发机上运行 `bash tests/openssh/run.sh`。`--owner-service` 只接受指定非特权桌面 UID。服务、维护者和助手分别使用独立身份。凭据入口限定为打包主窗口调用的本机原生对话框、独立维护者身份的 `zterminald --maintain` 交互控制台。后者要求可信终端，秘密关闭回显，禁止参数、管道和环境传入。禁止将密码、私钥、密钥文件路径或通用签名接口暴露给 WebView、CLI、MCP。保存受管主机不授予助手权限。受管主机的桌面授权和撤权通过原生确认窗口，跨机上传的预期摘要只能由维护者在系统窗口提供或本机文件选择器计算。`manage_hosts` 禁止直接转发 `grant` 与 `revoke`。创建授权时校验已展示的主机配置版本。选择审核文件不得接收 WebView 提供的本地路径。测试不得使用宿主机的密钥库或真实账号。变更任务接口时复测不同 UID、幂等、撤权、中断、重启和文件摘要。可选的真实客户端及锁屏测试见[试用指南](docs/headless-tasks.md)。

涉及 Linux 或 Windows 认证服务时，先看[无头快速上手](docs/headless-quickstart.md)。`--headless` 仅使用独立账号的私有目录，旧 `--owner-service` 单独保留。Windows 管道分别校验所有者、访问控制、实际调用者 SID 和会话用途。手册必须绑定原账号、目标版本、授权内容、文件和有效期，不能将获批检查扩展为任意 Shell。协议与桌面行为有改动时，按 [Build 34](docs/build34.md) 在 Linux 回归并复核 Windows 的打包版与原生行为。

修改个人 MCP 时，先在有 GTK 和 WebKitGTK 运行库及 Python `cryptography` 的 Linux 环境执行 `python3 tests/desktop-mcp.py /可信安装目录/zterminal-mcp`，同一目录内须有同版打包的 `zterminal-desktop`。测试仅使用临时主目录，覆盖先登记再添加主机、旧版兼容和实时撤销。在有本地 Docker 的测试机上追加 `--openssh`，用一次性容器和回环端口验证指纹拒绝、登录、巡检、执行、脱敏和 SFTP 往返。

可追加 `--codex` 使用临时配置验证真实 Codex app-server。`zterminal_status` 和 `zterminal://status` 只返回本机接入和主机数量等汇总。测试要覆盖已登记但无主机、配置冲突及存储异常。不得以主机数量或 SSH 网络结果决定协议是否能初始化。

在 macOS 上使用 `python3 tests/desktop-mcp.py '/Applications/zterminal 2.app'` 验证安装后的应用。保留包内二进制原名，以运行中的主程序为准定位相邻 MCP。覆盖 Finder 自动改名、同机多副本、个人应用目录、权限变化和临时隔离路径。用户目录和自定义安装路径不得传给 Webview。

涉及跨机任务、助手配对或交付时，另运行 `bash tests/openssh/paired.sh`。修改托管代理时，打包后运行 `python3 tests/desktop-listener.py apps/desktop/src-tauri/target/debug/zterminal-desktop target/debug/zterminal-bridge`。按[单执行机指南](docs/paired-executor.md)用隔离账号验证身份、锁屏、断网、分步结果和撤权。真实客户端仅用隔离虚拟桌面和本地测试响应。

涉及 SSH、文件写入或数据库时，用一次性测试身份和隔离目标验证正常、越权和失败路径。上传测试覆盖服务中断、损坏前缀、取消清理和远端独立校验。下载测试覆盖摘要错误、撤权、重复领取与禁止覆盖。日志测试覆盖截断、遮盖、软链接和撤权，终端测试覆盖版本、尺寸、退出、关闭、关闭回显、禁用历史、Vim、回填和未提交输入。目录测试跨至少两页，验证无重复和非法游标。增量输出测试覆盖跨包过滤、游标缺口和重启，归档测试覆盖过期、去重与篡改。可运行 `ZTERMINAL_TEST_GIB=1 bash tests/openssh/run.sh` 验证 1 GiB 双向传输上限。交付时列明实际运行的检查及未覆盖的平台。变更协议、目录或架构时同步更新示例和相关文档。功能清单只在对应行为通过验收后勾选。
