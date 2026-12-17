# zterminal 开发指南

本文件适用于整个仓库。项目文档用中文，代码标识符沿用英文。先根据任务查看对应资料，修改范围以本次需求为准。

## 从哪里开始

- [README](README.md) 说明当前能运行的内容、依赖和启动方法。
- [系统架构](docs/architecture.md) 定义进程、信任边界、依赖和开发顺序。
- [功能清单](docs/features.md) 中 C01–C23 代表开发项，S01–S12 是使用场景。[需求文档](docs/requirements.md#6-试点验收清单)中的 A1–A10 是验收依据。旧 F 编号见[对照表](docs/feature-reuse.md)。
- [技术选型](docs/tech-stack.md) 区分确定的架构和待验证的依赖。引入第三方实现前核对版本、许可与平台支持。

## 改动放在哪里

| 改动 | 入口 |
| --- | --- |
| 本机协议、请求与返回类型 | `crates/protocol`。先定义合法输入、错误与兼容策略，补协议测试 |
| 授权、任务与手册规则 | `crates/core`。保持可独立测试，外部能力由接口注入 |
| 本机 IPC、消息边界、超时 | `crates/ipc`。只依赖协议类型，不反向依赖后台或桌面 |
| 后台启动、运行时资源与适配器 | `apps/daemon`。在这里装配核心与实际 I/O |
| CLI、MCP | `apps/cli`、`apps/mcp`。复用 IPC，MCP 的 stdout 仅写协议 |
| 桌面桥与前端 | `apps/desktop/src-tauri` 和 `apps/desktop/src`。显式登记 Tauri 命令，前端只维护交互与呈现 |
| UI 原型 | `apps/desktop/src/preview` 使用内存示例，保持单文件版可离线运行。评审阶段不接入真实命令、文件传输、凭据或模型 |
| 跨进程测试 | `tests`。隔离运行目录，清理本次测试创建的进程和数据 |
| Linux 开发实验 | `scripts/discovery-lab.mjs` 只装入虚构主机。`apps/desktop/lab` 与 `apps/daemon/examples/pty_probe.rs` 验证本地 PTY。`apps/daemon/tests/ssh.rs` 验证回环 SSH 认证。`tests/openssh` 验证独立系统账号、密钥库和 OpenSSH。各实验保持独立入口 |

## 实现约定

1. 普通通道只允许只读状态查询。Linux 受控通道可按授权列出主机。独立任务通道只接受固定检查、增量输出查询、已批准的上传和下载、上传续传、下载领取、取消和状态查询。助手操作都要核验原 UID 及有效授权。跨账号任务查看、维护者取消、审计查询与归档只走维护者通道。扩展业务操作时，先在后台验证真实调用方、目标与授权，补上拒绝路径。客户端自报的身份、同一用户的文件权限或一个按钮都不能代替后端授权。
2. 主机只向助手暴露获准的标识和操作。凭据、私钥、签名接口及解密密钥不进入命令行、助手环境、模型上下文、日志、错误、教程和测试快照。不要在仓库内保存真实主机配置。
3. 交互终端、自动化命令、SFTP 分开处理。上传、下载、执行分别授权。核对下载内容后才允许领取，接收端只在私有目录内发布已校验的新文件。助手不得向用户正在输入的终端注入按键。传输文件正文不经过模型。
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

涉及主机列表或本地终端时，在完成上述构建后，在隔离 Linux 环境使用系统 Chromium 验证。可设置 `CHROMIUM_PATH`。PTY 实验执行当前用户的真实 Bash，Vim 用例需 `/usr/bin/vim.tiny`。

```sh
npm --prefix apps/desktop run test:discovery
cargo build --locked -p zterminald --example pty_probe
npm --prefix apps/desktop run test:pty
```

在 Linux 上可用 `cargo test --locked -p zterminald --test ssh` 单独复核指纹变化、凭据锁定和轮换、撤权、二次认证、超时及 Shell 隔离。`--controlled-ssh` 实验只允许回环地址，凭据走单独的匿名二进制通道。

修改 Linux 主机管理、认证、凭据、任务或传输时，在有 Docker 的隔离开发机上运行 `bash tests/openssh/run.sh`。`--owner-service` 只接受指定非特权桌面 UID。服务、维护者和助手分别使用独立身份。仅允许本地打包的原生窗口接收凭据。禁止将密码、私钥、密钥文件路径或通用签名接口暴露给 WebView、CLI、MCP。保存主机不授予助手权限。桌面授权和撤权通过原生确认窗口，`manage_hosts` 禁止直接转发 `grant` 与 `revoke`。创建授权时校验已展示的主机配置版本。选择审核文件不得接收 WebView 提供的本地路径。测试不得使用宿主机的密钥库或真实账号。变更任务接口时复测不同 UID、幂等、撤权、中断、重启和文件摘要。可选的真实客户端及锁屏测试见[试用指南](docs/headless-tasks.md)。

涉及 SSH、文件写入或数据库时，用一次性测试身份和隔离目标验证正常、越权和失败路径。上传测试覆盖服务中断、损坏前缀、取消清理和远端独立校验。下载测试覆盖摘要错误、撤权、重复领取与禁止覆盖。增量输出测试覆盖跨包过滤、游标缺口和重启，归档测试覆盖过期、去重与篡改。可运行 `ZTERMINAL_TEST_GIB=1 bash tests/openssh/run.sh` 验证 1 GiB 双向传输上限。交付时列明实际运行的检查及未覆盖的平台。变更协议、目录或架构时同步更新示例和相关文档。功能清单只在对应行为通过验收后勾选。
