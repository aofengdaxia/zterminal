# Build 34 · Linux、Windows 与无头运维

## 先试个人主机

Linux 安装包从应用菜单启动，解压版运行 `bin/zterminal-desktop`。Windows 安装版从开始菜单启动，便携版请先解压全部内容，再打开 **`zterminal-desktop.exe`**。`zterminal.exe` 是命令行客户端。Windows 桌面需要 x64 版 Windows 10 1809 或更新系统、ConPTY 和 Microsoft Edge WebView2 常青版运行时。Linux x86_64 桌面包需要 glibc 2.39 或更新版本、GTK 3 和 WebKitGTK 4.1。Linux 无头包需要 glibc 2.34 或更新版本和 libgcc。无头工具不需要桌面运行时。

1. 软件启动进入一个真实本地终端。Linux 使用 Bash，Windows 使用 Windows PowerShell。点「＋」新开会话，拖动标签到窗格边缘分屏。右上角时钟按会话启用命令历史。
2. 打开「＋ → 远程主机 → 个人主机」。输入名称、地址、用户名，在系统窗口录入密码，或选私钥和配套用户证书。可粘贴 `主机:端口` 或 `[IPv6]:端口`。首次登录核对服务器指纹。Linux SSH 的本机确认与服务器指纹核对各有用途。
3. 用同一台个人主机打开文件传送，试一次右键文件夹上传和下载。远程目录与本机目录各有地址栏。点输入框后按回车前，或目录打开失败时，传送会暂停，避免使用上一次的目标。筛选列表会保留同页已选文件，并显示被筛选隐藏的数量。
4. 选中脚本或配置，在右侧编辑后核对差异再保存。切换到别的标签时，较慢的文件打开请求不会抢走焦点。Windows 本机文件仍需通过系统选择器核对，历史只在标签存活期间保留。Linux 和 Windows 支持小型文本的系统只读预览，常见图片和音视频的 Quick Look 只在 Mac 提供。
5. 打开「＋ → 数据库管理」，选择 MySQL 或 PostgreSQL。先测试直连或通过**个人主机**建立 SSH 隧道。测试通过后可查表、改结构、批量修改、运行选中 SQL、导入导出和备份恢复。切换库和断开时保留该工作区内对应连接的 SQL 草稿，不保存登录口令、结果和写权限。结果会标明执行的是选区还是编辑器内容。详见[数据库操作](database.md)。
6. 在「设置 → 模型与终端」选择模型协议、服务器和 API Key，测试后保存。试着输入「当前用了多少内存」。按回车采纳未修改的建议会触发一次结果解读。手动命令用 Tab 按需解读。解读附带能核实对应关系的脱敏命令。仅拿到末尾片段时，会标明可见范围。按 Ctrl Shift I 主动提问，Ctrl Shift E 解释建议，Ctrl Shift O 打开文档。Mac 使用 ⌘ I、⌘ E、⌘ O。
7. 在终端历史中整理个人操作手册，按步骤填回并确认。Windows PowerShell 集成依赖 PSReadLine 和可识别的提示符。自定义提示符、全屏程序或没有可靠的命令边界时，自动记录与解读会受限。可选中输出主动请求解释。

Linux 和 Windows 的个人主机与受管主机分开保存。新建个人主机不会授予任何助手权限。个人凭据和模型密钥在用户专属的应用数据目录内加密，不调用系统钥匙串。能读取目录内密钥和密文的同账号软件可能解密其中数据。要隔离可读本机文件的 AI 工具，请用下面的独立账号模式。

## 让助手在锁屏时工作

按[无头快速上手](headless-quickstart.md)准备服务、维护者、助手三个账号。可以全程不用图形界面。桌面方式则从「本机自检」绑定认证服务，在「受管主机」录入目标，在「主机授权」给具体账号批准操作。用助手账号打开「MCP 接入」，选择本机受管或已配对执行机，检查授权后再注册。

| 操作 | 维护者 | 助手 |
| --- | --- | --- |
| 登录和换密 | 原生系统窗口或 `zterminald --maintain host` 在交互终端处理 | 只见允许的别名、环境和能力 |
| 命令 | 固定绝对程序路径、逐个参数、工作目录、时限 | 以 `scope` 引用。不能改命令、注入用户终端或取得私钥 |
| 手册 | 预先授权，或核对具体计划再批准 | `doctor` 查看可用操作，`runbook preview` 生成计划，再申请或执行 |
| 文件 | 独立核对方向、路径、大小、摘要 | 通过专用目录发送、领取或显式续传。不能任意浏览受管文件系统 |
| 撤权 | 可查任务、请求停止、按授权撤销、核对审计 | 同一请求编号恢复结果。未确认的操作不会自动重跑 |

个人交互手册与助手手册分开。助手版本只含批准的动作和作用域，不能直接运行个人历史里的原始命令。一个计划只绑定一台主机。跨机审批可以从维护者的可信终端登录执行机处理。没有持续交互式助手 Shell、手机推送审批、自动回滚或多机调度。

## 传输与恢复边界

- 个人 SFTP 的文件夹传送从右键菜单进入。预览相对路径，可排除文件，保留空目录，拒绝合并同名目录。每次最多 96 项，含根目录在内最多 12 层，单文件最大 1 GiB。遇到链接、特殊文件、受保护名称、不完整列表或冲突时停止相应操作。普通文件沿用校验、暂停、取消和任务续传。权限、时间戳、链接及文件夹整体事务不随清单复制。
- 个人文件队列不是备份镜像。关闭标签不会重放未发送条目，已完成项目保留。文件夹创建结果不明时，子项不会发送到该目录。传送过程中请勿更换两端目录或写入源文件。
- 受管 SFTP 按单文件授权。恢复中断的下载时，后台核对同一来源、有效授权和原始前缀，完整校验后才可领取。没有可信前缀时，从头下载。服务重启、断网或超时后，应先查询原任务。
- 数据库工具依赖本机官方客户端。Windows 依次检查标准安装路径，Linux 检查系统工具目录。SQL 编辑器支持单条语句。表格预览、事务要求和恢复风险见数据库文档。
- Windows 和 Linux 均可作为操作端与执行机。测试目标服务器采用 Linux OpenSSH。远端 Windows Shell、Windows OpenSSH 强制命令、原生 WebView2、不同 SID 的完整交互，以及其他桌面发行版仍需在目标系统验收。Windows 测试包没有 Authenticode 签名。

## 复测入口

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --workspace --locked
npm --prefix apps/desktop run offline
npm --prefix apps/desktop run build
npm --prefix apps/desktop test
cargo build --locked -p zterminald --example pty_probe
npm --prefix apps/desktop run test:pty
node --test tests/status.test.mjs
npm --prefix apps/desktop run test:discovery
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --check
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
```

隔离 Linux 环境的真实 SSH、SFTP、审批、断线、服务与数据库用例见仓库的 `tests/openssh/desktop.sh`、`tests/openssh/services.sh`、`tests/openssh/run.sh`、`tests/openssh/paired.sh`、`tests/desktop-databases.sh`。使用一次性测试主机和临时账号。请勿把真实的服务账号、密钥目录或用户主目录挂到测试容器中。
