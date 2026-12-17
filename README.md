# zterminal

面向维护者、Codex 和 Claude Code 的跨平台终端项目。桌面、CLI 和 MCP 共用 Rust 后台。Linux 桌面另有独立的 SSH 认证服务。

**P0.2 已接通 Linux 无头任务。** [试用 CLI 和 MCP](docs/headless-tasks.md) 运行固定检查、跟随输出、分块上传、续传、下载及取消任务。维护者可在「齿轮 → 任务记录 → 后台任务」查看进度与输出，或在「＋ → SSH 主机」中[管理主机、核对指纹并测试登录](#linux-桌面-ssh-主机管理)，也能[管理助手授权](docs/headless-tasks.md#在-linux-桌面授权)及查看审计记录。凭据由独立服务加密保存。另有[受控主机列表](#核对主机授权)、[真实本地终端](#试用真实本地终端)和可[浏览表与运行只读 SQL](#数据库工作区)的 V5.5 离线原型。

[开发路线图](docs/roadmap.md) · [系统架构](docs/architecture.md) · [开发指南](AGENTS.md) · [功能清单](docs/features.md) · [产品需求](docs/requirements.md) · [技术选型](docs/tech-stack.md) · [开源调研](docs/research.md)

## 试用交互原型

如已有单文件预览，直接用现代浏览器打开 HTML 即可。也可用 Node.js 24 和 npm 从仓库根目录构建。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop run offline
```

打开 `apps/desktop/dist-offline/index.html`。这份文件可以单独复制，运行时无需联网、安装 Rust 或启动后台。主机、文件、数据表、命令输出、资源指标和 AI 回答均由页面模拟。请勿输入真实凭据或敏感内容。刷新后会话重置，允许本机存储时保留预置主机的脱敏命令记录。

默认只显示一条标签栏和一个终端。可以按以下顺序试用。

1. 点击标签栏的「＋」或按 Ctrl / ⌘ K，选择终端、文件或数据库，再搜索主机。重复选择同一主机可以打开独立会话。文件标签可模拟上传和下载，数据库标签可浏览表结构和查询示例数据。设置与帮助也在这里打开。
2. 把 `api-prod-02` 标签拖到 `web-prod-01` 右边缘，看到分屏预览后松手。再把本地终端拖到右侧窗格下边缘，可同时观察三个窗口。拖动分隔线调整比例，双击均分。双击标签放大或还原。拖动终端底部手柄回标签栏收起一个窗格，或从右上角齿轮菜单选择“合并为标签”。标签太多时可横滑、左右拖动或使用滚轮。
3. 在终端提示符后依次输入 `docker ps`、`docker ps 是什么意思`、`history`。命令显示 `$` 或 `%`，提问显示紫色 `✦`。问答临时显示，按 Esc 收起，历史只保留命令。原型采用本地规则分类。可以点击提示符切换本次用途，用 `?` 开头明确提问，或用 Ctrl / ⌘ Enter 按命令提交。
   也可以输入 `docker ps -a | grep -i "web"`，观察命令名、子命令、选项、管道和字符串的实时配色。历史、AI 建议和手册步骤沿用相同配色。高亮只帮助阅读，原型不会真正执行 Shell 管道。
4. 在 `web-prod-01` 执行 `pwd`，从「＋」打开同一主机的第二个终端，执行 `uptime`。点击第二个终端右上角的时钟图标。“本次会话”只显示 `uptime`，“这台主机”还可以找到 `pwd`。“Shell 历史”单独展示这个会话的模拟 `history`。可按命令或目录搜索、复制、回填，回填后按回车才运行。
5. 输入 `? 检查磁盘空间`，点“填入终端”，按回车运行 `df -h`。再问“看看内存”，点“模拟执行”核对会话后确认。成功采纳的示例命令按会话自动汇入手册草稿。输入“保存为手册”或从右上角齿轮菜单打开“操作手册”，审阅后命名保存。可以选 `staging-01` 查看换机回放效果。
6. 需要复用手工操作时，在 `web-prod-01` 的文件标签中上传示例文件 `app.tar.gz`，回到对应终端输入 `ls -la`。在右上角齿轮菜单打开“任务记录”，点“选取步骤”，选中同一主机的传输和命令，按执行顺序整理成手册。

预置主机各自保留最近 300 条本机记录，可在“这台主机”下清空。完整保存的范围限于已知示例命令，其他参数和未知内容会隐藏。记录不含输出、AI 对话或未执行的建议。临时添加的主机及浏览器禁用存储时的记录仅在当前页面有效。离线 HTML 的本机存储取决于浏览器和文件位置。

### 数据库工作区

1. 点击「＋ → 数据库 → db-primary」。左侧展开 `ops → public → 表`，点击 `services` 查看数据，点表名前的箭头查看字段。可以搜索库、表和字段，拖动分隔线调整宽度。窄窗格用左上角按钮展开对象树。
2. 在右侧“数据”页输入 `stopped` 查看已停止的服务。点击列名依次升序、降序、还原。复制按钮会复制全部筛选结果及列名。切到“结构”查看类型、主键和是否允许空值。
3. 进入“SQL 控制台”，点击“运行”或按 Ctrl / ⌘ Enter。可以修改示例或选中一条 SQL 执行。试用下面的查询，找出部署失败的服务和所在区域。

```sql
SELECT d.service, d.version, s.region, d.deployed_at
FROM deployments AS d
JOIN services AS s ON s.service = d.service
WHERE d.status = 'failed'
ORDER BY d.deployed_at DESC;
```

每个数据库标签按数据库类型、库和表分别保留草稿与上次结果，关闭标签或刷新后清空。每次查询只加载当前示例库，由预览包内置的 SQLite 引擎在浏览器中执行。PostgreSQL 展示 `public.services`，MySQL 展示 `ops.services`，两者都可用 `services`。实际语法以 SQLite 为准，不会连接所选主机。

演示支持单条 `SELECT` 或只读 `WITH` 查询。每次最多返回 500 行、64 列，超过 4 秒自动停止。可随时点击“停止”。真实 MySQL、PostgreSQL 连接和数据修改仍在后续计划中。

### 配置终端的 AI 模型

所有终端共用一套模型配置。从右上角齿轮进入“设置 → AI 模型”，在“模型提供商”下拉框中选择 OpenAI、Anthropic、Google Gemini、DeepSeek、通义千问、Kimi、OpenRouter、Ollama 或 LM Studio。选中预设后自动填入地址和模型 ID，也可以手动修改。Google Gemini 使用其 OpenAI 兼容接口。

1. 在同一个下拉框里选择“自定义服务”，选接口格式，输入 `https://gateway.example.com/v1`。手动输入演示码 `demo`，请勿使用真实密钥。地址为 `localhost`、`127.0.0.1` 或 `[::1]` 时可留空。切换提供商或修改服务器地址时会清空密钥框。
2. 核对地址下方的请求预览。只填协议和主机时自动补上 `/v1`。已有路径的地址会保留该前缀，已含完整请求路径的地址不会重复拼接。表中以 `https://gateway.example.com/ai/v1` 为例。

   | 接口格式 | 请求路径 |
   | --- | --- |
   | OpenAI Chat Completions | `/ai/v1/chat/completions` |
   | OpenAI Responses | `/ai/v1/responses` |
   | Anthropic Messages | `/ai/v1/messages` |

3. 地址和密钥就绪后，模型列表会自动加载。点击模型名称展开列表，输入文字筛选，用方向键选择并按回车确认。也可以直接填写模型 ID，手填内容在刷新列表后保留。
4. “检查配置”只校验格式。“测试连接”单独模拟当前模型能否回复，不会保存或启用草稿。修改地址、密钥、接口格式或模型后，原测试结果失效。
5. 点“保存并使用”，回终端输入 `? 检查磁盘空间`，模拟回复会标注所选服务和模型。新设置会替换原配置，对所有终端的后续提问生效。关闭设置标签会丢弃未保存的修改，刷新页面会重置已保存的配置。

**以下结果均为离线模拟。** 列表和连接测试不发起网络请求，不消费模型额度，不能验证真实账户或模型的可用性。

| 试用方式 | 预期效果 |
| --- | --- |
| 地址用 `https://manual.example.com/v1` 或 `https://empty.example.com/v1`，手填 `my-model` | 分别演示无列表接口和空列表，仍可通过模拟测试 |
| 在自定义服务手填 `team-private` | 测试时提示 403，无权使用此模型 |
| 手填 `missing-model` 或将地址设为 `https://auth.example.com/v1` 并输入演示码 | 分别模拟 404 找不到模型或 401 认证失败 |
| 地址用 `https://offline.invalid/v1` | 模拟获取列表与连接测试超时 |

## 运行无头程序

使用稳定版 [Rust](https://rustup.rs/) 和系统链接器。在仓库根目录打开两个终端。无头程序不需要 Node.js、Tauri 或图形环境。

第一个终端启动后台并保持运行。

```sh
cargo build --locked
cargo run --locked -p zterminald
```

第二个终端检查服务。

```sh
cargo run --locked -p zterminal -- status --json
```

当前版本预期输出如下。

```json
{"protocol_version":1,"service_version":"0.1.0"}
```

后台不会自动启动。未连接时 CLI 以非零状态退出。使用 Ctrl+C 正常停止后台。Unix 默认使用 `~/.zterminal/service.sock`，目录仅允许当前用户访问。Windows 使用命名管道。需要隔离多个实例时，将相关进程的 `ZTERMINAL_RUNTIME_DIR` 设为同一个专用绝对目录。Unix 上该目录应归当前用户所有，权限为 `0700`。

## 验证 CLI 和 MCP

构建无头程序后，使用 Node.js 24 运行跨进程测试。测试自行启动临时后台、CLI 和 MCP 客户端连接，无需安装 npm 包、配置远程主机或提供密码。

```sh
cargo test --workspace --locked
node --test tests/status.test.mjs
```

在支持 stdio 的客户端中，可将 MCP 启动命令设为仓库下 `target/debug/zterminal-mcp` 的绝对路径，Windows 添加 `.exe`。无需参数。工具 `zterminal_status` 查询已启动的后台，`zterminal_list_hosts` 查询授权主机。普通启动的 CLI 和 MCP 没有主机权限。无需修改实际客户端配置即可运行上述测试。

## 核对主机授权

在 Linux 上使用 Rust 和 Node.js 24。启动器会在临时目录启动独立后台，装入两台虚构主机，为两个 CLI 进程分配不同通道，分别调用 `zterminal hosts list --json`。退出时清理实例。

```sh
cargo build --locked
node scripts/discovery-lab.mjs
```

| 启动器分配的身份 | 可见主机 | 显示的权限和范围 |
| --- | --- | --- |
| `uploader` | `orders-test` | 上传到 `orders-inbox`、运行固定检查 `config-check` |
| `reader` | `logs-test`、`orders-test` | 读取各自的 `service-log` |

列表只用于核对授权，该启动器没有上传、运行检查或读取日志的权限。授权仅在该实例的内存中生效。修改客户端名、环境变量或请求字段都不能选取身份。该实验依赖可信启动器和预先选定的客户端，详见[身份与协议限制](docs/architecture.md#linux-受控主机查询)。

`zterminal hosts list --json` 和 `zterminal_list_hosts` 的成功结果都有 `hosts` 数组。已验证的身份没有获准主机时返回 `{"hosts":[]}`。未获验证返回 `access_denied`，后台离线返回 `service_unavailable`。CLI 失败时退出码非零，错误 JSON 写到标准错误。MCP 通过 `isError` 和文本错误码报告失败。

在有图形界面的 Linux 开发机上安装下方的桌面依赖后，可在同一实验中核对桌面端。

```sh
npm --prefix apps/desktop run tauri -- build --debug --no-bundle
node scripts/discovery-lab.mjs --desktop
```

打开「＋ → 授权主机」，应看到上传身份对应的一台主机和两项权限。可搜索别名、主机 ID 或环境，点刷新立即复查。窗口打开期间每 5 秒复查，断线后清空。切换到「演示主机」可继续体验模拟终端、文件和数据库。普通 Tauri 启动没有授权通道，浏览器与离线 HTML 仅提供演示。

## 验证本机 SSH 认证

在 Linux 上从仓库根目录运行。需要稳定版 Rust 和 C 工具链。测试程序启动独立的 `zterminald` 和仅监听 `127.0.0.1` 随机端口的 SSH 服务，现场生成主机密钥、测试账号凭据和解锁密钥。无需启动系统 sshd、创建系统用户或提供任何密码。

```sh
cargo test --locked -p zterminald --test ssh
```

五项集成测试覆盖以下情形。

- 预先核对指纹后，用 Ed25519 私钥或密码登录，认证后立即断开。指纹变化时，服务端收到的公钥、签名和密码请求均为零。
- 轮换凭据、锁定与解锁、改别名、改绑登录身份。旧授权和旧凭据不能因改回原配置而自动恢复。
- 授权范围不符、握手中撤权、连接超时、目标不可达。超时后不自动重试。
- 服务端要求第二步验证时返回 `verification_required`，停止无人值守认证。
- 在同账号测试 Shell 中检查进程内存访问权限、描述符继承、临时目录和普通套接字。发现通道不能提交认证请求。

该回环实验使用 `--controlled-ssh`，凭据只保存在内存，退出后清除。请勿向测试控制器导入真实凭据。实验和下方的桌面登录测试均不开远端 Shell、不传文件、不转发 Agent。

## Linux 桌面 SSH 主机管理

**先用一次性账号验证。** 在装有 Rust 和 Docker 的 Linux 开发机上运行 `bash tests/openssh/run.sh`。脚本建立内部网络，用两个临时容器运行 OpenSSH 和客户端。在客户端容器内用独立系统账号验证桌面授权、助手拒绝、GNOME Keyring 和重启恢复。无需提供服务器、密钥或密码。结束时自动清理容器和网络。

要在桌面试用，按[桌面开发环境](#启动桌面开发环境)安装依赖，打包本地前端。浏览器、离线版和 Vite 开发页面无法管理真实主机。

```sh
cargo build --locked -p zterminald
npm --prefix apps/desktop ci
npm --prefix apps/desktop run tauri -- build --debug --no-bundle
```

在隔离环境中将 `target/debug/zterminald` 和 `apps/desktop/src-tauri/target/debug/zterminal-desktop` 安装到助手无法修改的可信目录。下表中的 UID 仅作示例，使用各账号的 `id -u` 确认实际值。服务和桌面在同一 Linux 网络命名空间中运行，双方核验对端 UID，拒绝 root 和相同 UID。

| 运行身份 | 启动方式 |
| --- | --- |
| 独立认证账号，示例 UID 12001 | 在该账号自己的 D-Bus 会话中解锁 Secret Service 默认密钥库，启动 `zterminald --owner-service 12002`。参数是允许管理主机的桌面 UID |
| 维护者桌面账号，示例 UID 12002 | 从可信启动环境运行 `ZTERMINAL_AUTH_UID=12001 zterminal-desktop`。环境变量固定认证服务的 UID |
| 助手账号 | 使用第三个受限账号，不共享桌面、会话总线、凭据文件、启动配置和管理员权限。助手与维护者共用同一 UID 时，上述隔离不成立 |

1. 打开「＋ → SSH 主机 → 新建 SSH 主机」，输入名称、环境、地址、端口和登录账号，选择密码或 Ed25519 私钥。
2. 点击「读取主机指纹」。通过服务器控制台或管理员独立核对 SHA-256 指纹。使用 Ed25519 主机密钥的服务器可在控制台运行 `ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub`。无法核实时取消。
3. 勾选已核对，点击「继续验证登录」。在原生窗口中再次确认目标，输入密码或选择未加密的 OpenSSH Ed25519 私钥。只有重新握手匹配且登录成功才保存。编辑也需重新验证。
4. 可以按名称、地址、账号或环境查找主机。「测试连接」使用已保存的指纹与凭据，登录完成即断开。若指纹变化，停止登录并独立核实原因。「删除」会一并删除该记录中的凭据，导入时选取的原始私钥文件仍由维护者保管。

认证账号在 `$XDG_DATA_HOME/zterminal/hosts-<桌面 UID>.zt` 保存加密快照，未设置数据目录时使用 `~/.local/share`。主密钥保存在该账号的系统密钥库中。锁定后需要在认证账号解锁，主密钥丢失时单凭快照无法恢复。详见[认证适配器](apps/daemon/src/adapters/README.md)。

**保存主机不会授权助手。** 「授权主机」仍展示独立实验的列表。在「＋ → SSH 主机」找到目标，点「助手授权 → 新建授权」，选择助手账号、操作和有效期，再在系统窗口核对并确认。也可继续使用 `zterminal access`。编辑并保存、轮换凭据或删除主机都会撤销该主机的所有助手权限。

## Linux 无头任务

先阅读[试用指南](docs/headless-tasks.md)，按账号分别设置认证服务和暂存目录。

| 入口 | 操作 |
| --- | --- |
| 维护者桌面 | 「＋ → SSH 主机 → 助手授权」按主机查看、创建和撤销权限。「齿轮 → 任务记录 → 后台任务」查看真实执行结果 |
| 维护者 CLI | `zterminal access list` 核对目标，`grant-check`、`grant-upload` 和 `grant-download` 分开授权，`revoke` 撤销。`tasks`、`output`、`stop` 管理任务，`archive` 归档，`audit` 查询[审计记录](docs/headless-tasks.md#6-维护者查看审计) |
| 助手 CLI | `zterminal hosts list` 查看范围。`zterminal tasks check` 提交检查，`output --follow` 跟随输出，`upload` 上传，`resume` 续传，`download` 下载，`fetch` 领取，`get` 或 `lookup` 查询，`cancel` 请求取消 |
| 助手 MCP | 设置 `ZTERMINAL_TASK_UID` 后可提交检查、按游标读取输出、查询及取消任务。`ZTERMINAL_UPLOAD_DIR` 启用上传与续传，`ZTERMINAL_DOWNLOAD_DIR` 启用下载与领取 |
| 隔离验证 | `bash tests/openssh/run.sh` 测试真实 OpenSSH、SFTP、UID 隔离与重启。可选用 Codex 和 Claude Code 原生客户端在锁定的虚拟桌面下验证 |

只允许指定的无参数脚本和按摘要、大小和远端路径批准的双向单文件传输。上限为 1 GiB，禁止覆盖。[下载](docs/headless-tasks.md#下载与领取)需在暂存到期前领取。[断线后先查原任务](docs/headless-tasks.md#断线后先查原任务)，仅对发布前中断且未进入清理的上传续传。结果未知时人工核实。锁屏时机器需保持唤醒，认证服务和密钥库仍需可用。详见[验收记录](docs/roadmap.md#p02-无头任务验收)。

## 试用真实本地终端

**仅在隔离的 Linux 开发环境中运行。** 实验启动当前系统用户的真实 Bash。工作目录和 HOME 为临时目录，退出后清理，禁用 Bash 历史文件。Shell 仍有该用户的文件与网络权限。请勿输入凭据或运行不可信命令。

需要 Rust、Node.js 24、`/bin/bash` 和系统 Chromium。浏览器默认路径为 `/usr/bin/chromium`，可通过 `CHROMIUM_PATH` 指定。最后一条命令需要图形桌面。

```sh
npm --prefix apps/desktop ci
cargo build --locked -p zterminald --example pty_probe
npm --prefix apps/desktop run test:pty
npm --prefix apps/desktop run lab:pty
```

试着输入 `echo 你好`，调整窗口后用 `stty size` 核对行列，运行 `sleep 30` 后按 Ctrl+C，再用 `exit 7` 核对退出码。此实验通过独立进程管道连接 xterm.js 和 PTY，不需要启动后台。AI、命令记录、高亮、MCP 和离线原型均无法通过应用接口读写该会话。

## 启动桌面开发环境

使用 Node.js 24、npm 和 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。Linux 需要 GTK 3、WebKitGTK 4.1 等开发库。从仓库根目录运行以下命令。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop run tauri -- dev
```

Tauri 会启动 Vite 并打开交互原型。要验证真实通信，另行启动 `zterminald`，打开“设置 → 本机服务”查询版本。只开发界面时运行 `npm --prefix apps/desktop run dev`，浏览器预览不会连接后台。两种模式共用 `127.0.0.1:1420`，一次启动一种即可。

只检查前端可运行 `npm --prefix apps/desktop run build`。构建本机调试版可运行 `npm --prefix apps/desktop run tauri -- build --debug --no-bundle`。其他检查与代码归属见 [AGENTS.md](AGENTS.md)。

## 仓库布局

```text
apps/
  daemon/                 zterminald 后台
    examples/pty_probe.rs Linux 本地 PTY 实验
  cli/                    zterminal 命令行
  mcp/                    zterminal-mcp stdio 服务
  desktop/
    lab/                  独立 xterm.js 实验和浏览器测试
    src/                  React、TypeScript、xterm.js
      preview/            交互原型组件和内存示例数据
    src-tauri/            Tauri 2 Rust 桥，独立 Cargo 工程
crates/
  protocol/               共享请求与响应
  core/                   后台请求处理与业务规则
  ipc/                    本机通信
scripts/discovery-lab.mjs Linux 测试身份与授权启动器
tests/                    跨进程测试
docs/                     产品、架构与开发决策
```

[MIT 许可证](LICENSE)
