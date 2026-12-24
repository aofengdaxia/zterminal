# zterminal 使用与开发指南

[返回项目介绍](README.md) · [下载桌面版](https://github.com/aofengdaxia/zterminal/releases)

面向维护者、Codex 和 Claude Code 的跨平台终端。macOS、Windows 和 Linux 桌面版支持个人 SSH、SFTP、文档编辑、数据库和终端 AI，内置 MCP。

**[Build 42 · 服务器设置](docs/build42.md)**　在「设置 → 服务器」查找、编辑或连接主机。密码可直接粘贴在表单里，点眼睛短暂查看。

**[Build 41 · 追问执行结果](docs/build41.md)**　在同一个终端接着问，输入时可以核对和移除将要发送的结果。

**[Build 40 · Mac 原生运行](docs/build40.md)**　Apple 芯片选 `arm64`，Intel 选 `x86_64`。新建本地终端后，底栏会显示 zsh 运行架构，仅在系统确认转译时标注 Rosetta 2。

**[Build 39 · 自然语言脚本与 MCP 自检](docs/build39.md)**　说出目标，由模型选择命令或脚本。遇到 Codex 提示「未就绪」，可在「设置 → MCP 接入」点击已登记客户端旁的「自检」，再请 Codex 实际调用 `zterminal_status`。自检不会登录服务器。

**[Build 38 · Mac 识别当前应用内的 MCP](docs/build38.md)**　Finder 将应用命名为 `zterminal 2.app` 时也能直接登记。系统和个人「应用程序」目录都支持，无需改名或另装 CLI。

**[一次登记，自动使用个人主机](docs/build37.md)**

1. 只安装对应系统的桌面版。Mac 将 `zterminal.app` 移入「应用程序」。Windows 和 Linux 从系统菜单启动。
2. 在「设置 → MCP 接入」核对 IDE，点「一键登记」并确认，重载 IDE。已在 Build 36 开启个人接入的用户，点一次「升级登记」即可切换。
3. 在「＋ → 远程主机」保存并连接个人主机，核实首次连接的 SSH 指纹。已验证的主机可直接使用。以后增删主机无需再登记，直接让助手重新列出主机。

试试「用 zterminal 检查测试机的磁盘空间」。无需另装 CLI 或启动服务，电脑保持唤醒和联网，关闭窗口仍可调用。登记的 IDE 自动获得现有和以后新增的所有已验证个人主机的巡检、远程命令和上传下载权限。远程命令具有 SSH 账号的完整权限。个人模式信任同一系统账号，IDE 可能自动批准。

需要不同系统账号、逐次审批或常在线执行机时，使用[受管模式](docs/headless-quickstart.md)和「高级接入」。

[功能与平台验收](docs/implementation-status.md) · [文件、日志与审计](docs/headless-tasks.md) · [跨机配对](docs/paired-executor.md) · [数据库](docs/database.md)

### 版本记录

下列条目记录各版本发布时的范围。本版见 [Build 42](docs/build42.md)。往期见 [Build 41](docs/build41.md)、[Build 40](docs/build40.md)、[Build 39](docs/build39.md)、[Build 38](docs/build38.md)、[Build 37](docs/build37.md)、[Build 36](docs/build36.md)、[Build 35](docs/build35.md) 和 [Build 34](docs/build34.md)。

**[Build 33 · 脚本编辑、结果解读和文件分栏](docs/build33.md)**　三平台均可编辑本机 `.sh`。Mac 的远程脚本可在文件列表右边编辑，解读结果时附带对应命令。Windows x64 提供安装包和便携包，支持 PowerShell 和本机编辑器。

**[Build 32 · 文件传送和数据库连接](docs/build32.md)**　Mac 可多选或拖入多个文件，核对目录后整批传送。Mac 和 Linux 可前进、后退、按列排序，在登录数据库前测试凭据和访问权限，按环境、库名或地址找回连接。

**[Build 31 · 数据库表操作](docs/database.md#build-31-表操作)**　在 Mac 或 Linux 桌面版右键表名，可以修改字段、复制建表 SQL、新建同结构空表或单独备份。勾选多行可批量改值或删除，和新增记录一起预览、提交。

**[Build 30 · 单击终端中的文件名](docs/build28.md)**　在本机或 Mac SSH 标签执行 `ls`，单击 `nginx.conf` 等文档即可打开。能识别目录时，切换目录后仍可从旧输出打开当时的文件。按住 Option（Linux 用 Alt）单击可与终端并排显示，拖动仍可选中文字。

**[Build 29 · 数据库 TLS 连接排查](docs/database.md#build-29-连接排查)**　MySQL、PostgreSQL 可选用自定义 CA 证书，继续验证服务器身份。连接失败时分别提示端口拒绝 TLS、证书不受信任、地址不匹配或有效期异常。Mac 可使用已保存的 SSH 主机访问同机数据库。

**[Build 28 · 文件操作入口](docs/build28.md#文件传送右键菜单)**　Mac SSH 标签按 ⌘ O 可输入路径或浏览当前主机。文件传送左右两栏均可右键打开、传送、重命名和删除。

**[Build 27 · 从终端排查到配置生效](docs/build27.md)**　Mac 可从结果注释继续排查，关联同一主机的多份配置并核对 AI 修改。终端底部「配置」可定位 Nginx 和 PHP-FPM 默认文件，保存后可单独检查、确认重载或回退。Linux 版支持本机配置与多版本恢复。

**[在终端旁编辑和解读文档](docs/build26.md)**　Mac、Linux 和 Windows 均可从齿轮菜单打开本机文档。Mac 还可在文件传送中双击远程配置，用已配置的模型解读选区、预览修改并手动保存。Markdown 和 HTML 支持排版预览。离线版可从齿轮菜单打开文档示例。

**[一键注册 MCP](docs/build25.md)**　Mac 和 Linux 安装版中，用运行 IDE 的账号打开「齿轮 → 设置 → MCP 接入」。可为检测到的 Codex、Claude Code、Qoder、Cursor、TRAE、Windsurf、Antigravity 等客户端批量添加工具。注册只修改当前用户配置。远程操作请先配对执行机，再用独立助手账号输入接入码。

**把真实操作保存成自己的手册。** [Build 23 试用指南](docs/build23.md)介绍如何从终端历史和已完成任务整理步骤，用一句话找回、换参数、逐步核验。Mac 和 Linux 打包版中，从终端右上角时钟启用本次历史，运行 `df -h /` 和 `uptime` 后点「整理为手册」。下次从「齿轮 → 操作手册」搜索。命令逐条填入，按回车才会执行。

**从 Mac 或 Linux 把获批任务交给常在线 Linux 执行机。** [配对与客户端配置](docs/paired-executor.md)涵盖 Codex 和 Claude Code。用 `zterminal tasks deliver` 或 `zterminal_deliver` 一次提交文件和固定检查，按原请求 ID 查回两个步骤的结果。助手不需要操作桌面或获取目标机凭据。[Build 22 桌面接入指南](docs/build22.md)介绍「设置 → 执行机与助手」的配对、测试、代理控制和 MCP 配置。Linux 执行机的维护者可在「设置 → 受管主机授权」赋权。Mac 测试包内含 MCP，待真机验证。

**Linux 已进入 P0.3 桌面联调。** 打包版可以打开[真实本地 Bash、SSH 和 SFTP 文件标签](#linux-真实终端和文件)。 [试用 CLI 和 MCP](docs/headless-tasks.md) 运行固定检查、读取指定日志、跟随输出、分块上传、续传、下载及取消任务。维护者可在「齿轮 → 任务记录 → 后台任务」查看进度与输出，或在「＋ → 远程主机」中[管理主机、核对指纹并测试登录](#linux-桌面-ssh-主机管理)，也能[管理助手授权](docs/headless-tasks.md#在-linux-桌面授权)及查看审计记录。凭据由独立服务加密保存。另有[受控主机列表](#核对主机授权)、[真实本地终端](#试用真实本地终端)和可[浏览表与运行只读 SQL](#数据库工作区)的 V5.5 离线原型。

[Build 22 助手设置](docs/build22.md) · [Build 21 操作与复测](docs/build21.md) · [Build 19 体验复盘](docs/product-review-build19.md) · [功能实现清单与平台差异](docs/implementation-status.md) · [开发路线图](docs/roadmap.md) · [系统架构](docs/architecture.md) · [开发指南](AGENTS.md) · [功能清单](docs/features.md) · [产品需求](docs/requirements.md) · [技术选型](docs/tech-stack.md) · [开源调研](docs/research.md)

## 关闭保护与分屏

Mac 版的系统窗口按钮、Logo 和标签共用一条深色顶栏。拖动 Logo 或顶栏空白处可以移动窗口，双击空白处可切换最大化。拖动标签仍可分屏。

打包版用「＋」新建标签。Mac 可按 ⌘ K，Linux 和 Windows 可按 Ctrl Shift T。真实终端中的 Ctrl K 仍交给 Shell。只剩数据库标签时，向右、向下或拖动分屏会打开一个独立的本地终端。三端打包版右上角显示「本机手册」时使用真实记录，网页原型的示例手册只显示模拟结果。

点标签 ×、中键关标签或关闭应用窗口时，若有待提交的数据库更改、未执行的 SQL、未保存的手册草稿、可能仍在运行的命令或文件操作，先显示受影响的标签。关窗口还会检查隐藏标签。选「取消」可继续工作，确认关闭不会替你提交或保存。远程断线后请先核实任务结果。

未启用 Shell 集成的 SSH 或 PowerShell 无法可靠判断命令何时结束，提交命令后即使已返回提示符，关闭时也可能要求确认。系统强制结束进程时无法提供关闭保护。

## 找回命令与排查安装

- 终端里用 Mac 的 ⌘ F 或其他平台的 Ctrl Shift F 搜索当前窗格的滚动内容。回车找下一处，Shift 回车找上一处，Esc 回到终端。搜索不依赖历史开关。
- Mac 本地 zsh、Linux 本地 Bash 和有 PSReadLine 的 Windows PowerShell 可从终端右上角的时钟启用本次历史。个人主机的普通 SSH 可另开 Bash 历史标签，要求服务器有 Bash 4.4 或更高版本，原连接保持不变。按会话或主机身份查找最近 300 条经过筛选的记录。`df -h /` 可回填到空提示符，须再按回车才执行。未识别的参数可能只显示省略号。不会导入 Shell 旧历史。
- 打开「齿轮 → 设置 → 本机自检」，核对数据库备份工具和连接条件。Linux 与 Windows 可绑定独立的认证服务，Linux 还可在添加主机失败时展开修复指引并重试。只检查安装位置与权限，备份和恢复前仍需核对版本。

## 连接 MySQL 和 PostgreSQL

打包版 macOS、Linux 和 Windows 中点击「＋ → 数据库管理」。可在地址框粘贴 `主机:端口` 或不含密码和参数的 MySQL、PostgreSQL 连接串。核对账号、库名和环境，点「测试连接」，在系统窗口输入密码。测试成功后两分钟内，可沿用这次登录信息连接一次。测试不会保存连接。勾选加密保存后，登录成功才会写入本机。右键已保存的连接可测试、编辑、复制或移除。三端均可通过已配置的个人 SSH 主机访问内网数据库。

右键左侧的库、模式或表名，也可点旁边的「…」打开菜单。右侧可以浏览和编辑数据、修改结构或运行选中的 SQL。新连接默认只读，第一次修改时提示开启写入。支持 CSV 导入、整表和查询结果导出、单表和整库逻辑备份、空库恢复。备份和恢复依赖官方客户端工具，详见[数据库操作与限制](docs/database.md)。

## 个人主机与文件传送

「＋」提供本地终端、远程主机、文件传送和数据库管理四个入口。Linux 和 Windows 请选「个人主机」。受管主机走独立认证服务，文件操作范围见[下文](#linux-真实终端和文件)。

1. 从「设置 → 服务器」「＋ → 远程主机」或「＋ → 文件传送」点「新建 SSH 主机」。名称可留空，默认用地址。填写 IP 或域名、端口（默认 22）和用户名。常用主机可以取个易记的名字，列表按最近成功连接的顺序排列。
2. 选择密码时，在表单内输入或粘贴，点眼睛可查看 15 秒，再点立即隐藏。保存时自动去掉首尾空白，保留中间的空格。选择私钥时在系统窗口选择文件，加密私钥会提示输入口令。使用 OpenSSH 用户证书时还需要选择与私钥对应的 `*-cert.pub` 文件。
3. 「仅保存」不连接服务器。「保存并连接」或「保存并打开文件」会尝试登录。首次连接时，系统询问「信任这台服务器吗？」。指纹是服务器身份的标识。请和服务器控制台或管理员提供的 SHA-256 指纹比较，一致后再选「信任并连接」。取消不会发送登录凭据。
4. 以后可以按名称、地址或用户名搜索。点击已信任的主机即可连接，应用自动验证身份并复用登录信息。服务器身份变化会阻止登录，请先联系管理员查明原因。编辑时可只改名称。更换地址、端口、账号或登录方式时需重新提供登录信息。
5. 在「文件传送」选择主机，独立打开 SFTP。左栏是本机，右栏是远程。两个标签连接同一台机器时各自保留目录。

| 文件窗口操作 | 用法 |
| --- | --- |
| 直接跳转 | 点击地址栏输入目录，按回车进入，Esc 放弃。可输入远程绝对路径 `/srv/web-api`、本机 `~/Downloads`、相对路径 `../logs`。每栏可独立前进、后退、返回上级和起始目录。无法进入时保留原列表，点「重试」重新读取。点列标题可按名称、大小和修改时间排列本页 |
| 浏览本机 | 默认从主目录开始。输入本机主目录下的绝对路径也能跳转。其他位置请点「选择目录」，标题显示目录名，`@/` 代表本次选中的外部目录。每页最多 96 项，可筛选本页、切换隐藏项。不会列出应用凭据目录和常见密钥文件 |
| 上传和下载 | 从左栏或 系统文件管理器 拖到右栏上传，从右栏拖到左栏下载。点「上传文件」也可多选。行内「下载」默认保存到左栏目录，右键单个文件可选「下载到其他目录…」 |
| 批量传送 | 默认隐藏勾选框。⌘ 或 Ctrl 点选，Shift 连选，⌘ A 全选本页可传文件，也可点表头「多选」显示勾选框。核对两侧路径、文件名和总大小后开始。「暂停后续」会等当前文件结束，「继续剩余」只处理还没发送的文件 |
| 文件夹传送 | 右键目录上传或下载，先审阅相对路径。含根目录最多 96 项、12 层，单个文件最多 1 GiB。创建新目录，保留空目录，不合并同名目录，不复制链接或权限。各条目单独处理，失败后不回滚已成功的条目 |
| 同名文件 | 选择「另存版本」自动追加随机编号，例如 `app-4fe8a912.jar`，原文件保持不变。先核对目录和文件名 |
| 传输任务 | 文件窗口底部可暂停或取消当前文件。关闭文件标签后，在「齿轮 → 任务记录」按主机、文件名或任务 ID 查询，继续传输或取消并清理暂存 |
| 双击打开 | `.sh` 脚本、常见配置、Markdown、HTML 和纯文本进入[文档编辑器](docs/build33.md)，限 256 KiB。远程文档默认在右侧打开。Windows 本机文档需通过系统选择器打开。Linux 和 Windows 可只读预览 1 MiB 以内的文本。Mac 本机文档按住 Option 双击也可以在右侧打开。其他支持的日志、图片、PDF 等使用 macOS 快速查看，上限 64 MiB |
| 调整分栏 | 点击本机栏左上角的折叠按钮，远程栏会显示下载目的地。右侧编辑器可以折叠和关闭。折叠保留草稿，关闭未保存的文档会先询问 |
| 右键菜单 | 右键本机或远程条目，直接打开、分屏、传送、复制名称或管理文件。远程还可复制完整路径。空白处可新建文件夹、刷新或切换隐藏文件。也可在当前栏按 ⇧ ⌘ N 新建文件夹 |
| 重命名 | 选中本机或远程的文件或文件夹，点「重命名」或按 F2，回车保存，Esc 取消。只能修改当前目录内的名称，不能覆盖同名项 |
| 删除 | 选中后点「删除」，在系统窗口核对主机和路径。确认后永久删除普通文件或空目录，不能撤销，非空目录会保留 |

仅在可信的专用目录操作。不能通过软链接进入目录，远程根目录只供浏览。每批最多 96 个普通文件，按顺序传输，每个文件最大 1 GiB。上传读回远端暂存文件，下载读回本地暂存文件，核对大小和 SHA-256 后发布新文件。校验能发现传输差异，不能证明源文件可信。

关闭文件标签后，已提交的任务可以继续，还在排队的文件不会发送。**退出应用前先暂停**。重启后手动继续，应用会重新校验主机配置、源文件摘要和暂存内容。若发布结果未知，请先核对目标目录。点「仅移除记录」会保留文件并放弃后续的续传与清理入口。记录限 100 条，达到上限时优先淘汰最早的已完成或已取消任务。

**连接没有弹窗时**，先看远程终端中央的连接阶段。第一次连接要先从 SSH 服务取得主机指纹，服务器没有响应时不会弹出信任窗口。获取身份、再次握手、登录验证、启动 Shell 各自最多等待 15 秒，阅读系统确认窗口的时间单独计算。超时可能与出口 IP 白名单、安全组、网络或端口有关。调整后直接点「重新连接」，可沿用已保存的主机。重连会建立新会话，不重放命令。

**其他客户端能登录，但这里握手失败时**，可以点「兼容连接」。它会新建一次 SSH 连接，沿用已保存的主机、凭据和指纹，成功后底栏显示「SSH · 兼容」。兼容模式只用于当前 SSH 标签，不改变文件传送。遇到服务器身份变化或签名验证失败时，请先与管理员核实。若仍失败，点「复制诊断」即可获得连接方式、阶段和错误代码。可直接分享这几项，不用发送含账号和地址的整页截图。

### macOS 凭据与旧版升级

自 Build 8 起不再访问 macOS 钥匙串。Build 23 沿用 Build 8 至 22 保存的主机和模型配置。新建主机时填写一次服务器密码或选择私钥及证书。首次连接仍要核对服务器指纹。退出后再启动，SSH、文件传送和已保存的模型配置可直接使用，无需输入 Mac 登录密码。

**从 Build 7 或更早版本升级时，请重新添加一次主机并保存模型设置。** 旧版解密密钥只在钥匙串里。新版只检查旧文件是否存在，保留原文件及旧钥匙串条目，不会自动迁移、覆盖或删除它们。确认新版可用前请保留旧版应用和原始私钥、证书。

- 新版数据存放于 `~/Library/Application Support/io.github.aofengdaxia.zterminal/credentials/`，替换应用不会清空配置。
- 主机记录、密码、私钥、证书和模型 API Key 使用 AES-256-GCM 加密。随机主密钥单独保存在同一私有目录，只有当前账号有读写权限。能读取完整目录的程序或备份持有者也能解密数据。请勿分享该目录或将其提供给助手，建议启用 FileVault 并加密备份。
- 本地密钥缺失或校验失败时，会保留原文件并报错。恢复时需使用同一份可信备份中的完整目录。删除新版主机会移除对应记录，原始私钥和旧版记录不受影响，已打开的 SSH 终端需要手动断开。

三端个人 SSH 与[助手配对](docs/paired-executor.md)相互独立。Mac 测试包使用临时签名，未做 Apple 公证。Windows 测试包无 Authenticode 签名，原生 WebView2、不同账号及重启后登录仍需真机复核。

### 终端高亮与 AI

Mac 本地 zsh 直接给正在编辑的命令着色，能标出当前找不到的程序。Linux 本地 Bash、Windows PowerShell 和个人 SSH 可按提示符后的单行回显着色。可以试着输入 `docker compose -f ./infra/compose.yml ps --all` 或 `curl -s http://127.0.0.1:8080/health | grep -i 'status'` 观察配色，无需执行。账号、主机、路径、选项、端口、字符串和管道各有区分。常见错误、服务状态、地址和容量会在输出中着色，保留程序自带的颜色。多行或自定义提示符、正在输入的密码和全屏程序可能没有高亮。

1. 打开「齿轮 → 设置」，选提供商和接口格式，确认服务地址。在系统安全输入框粘贴 API Key。远程模型地址要求 HTTPS，本机回环地址可用 HTTP 并可不填密钥。
2. 从自动获取的列表选择模型或手动输入 ID。「测试连接」会让模型回复一次，可能产生费用。点「保存并使用」后，所有终端共用此配置。
3. 在常见的空提示符输入「看看磁盘还剩多少空间」。看到行尾「✦ 提问」后按回车。先输入空格再打「占用了多少内存」或粘贴带前导空格的问题也可以直接提问。英文或以命令名开头的问题可用 `? docker ps 是什么意思`。如果没出现提问提示，回车仍属于 Shell。自定义提示符或已有输入时可按 `Ctrl Shift I`（Mac 用 `⌘ I`）或点底部 AI。建议出现后可按 `Ctrl Shift E`（Mac 用 `⌘ E`）单独解释。
4. 如果 AI 追问，直接回答。模型根据目标选择单行命令或多行脚本，并简要说明思路。单行命令下方显示解释。**看到「↵ 执行并解读」后核对主机、命令及输出是否适合交给模型，再按回车。** 按 `Tab` 可以先放回原 Shell 编辑。直接补一句「只看根目录」会改写建议，按 ↑ 修改上一问，Esc 收起。
5. 试着问「检查 /etc、/var/log、/tmp 是否存在且可读，分别汇总异常，只读」。收到脚本时按回车展开预览，检查目标与目录。可直接修改，点「执行脚本」或在编辑区按 `Ctrl Enter`（Mac 用 `⌘ Enter`）。独立进程不继承临时变量。停止不会撤销已完成的修改。[适用范围与限制](docs/build39.md)
6. 提示符变化、已有输入或不支持括号粘贴时，Tab 只复制。建议超出当前可见宽度时先编辑核对。普通 Shell 命令仍直接执行。运行中文文件可用 `./工具`。

#### 结果旁的灰绿色注释

| 操作 | 终端的反应 |
| --- | --- |
| 自己输入 `df -h /` 并执行 | 回到空提示符时，结果旁显示 `# 按 Tab 解读结果`。按一下 `Tab` 或点击提示，原处显示等待状态，随后换成解读 |
| 问「磁盘还剩多少」，补充「只看根目录」 | 核对建议后按回车「执行并解读」。结果返回后自动回答原问题，例如 `# 根分区还剩 67 GiB。` |
| AI 提供脚本 | 展开核对后确认执行。查看输出和退出码。原样执行且通过筛选时自动解读一次，修改后不自动发送 |
| AI 显示单行建议时按 `Tab` | 先填回原 Shell 编辑。未经修改且回显匹配的建议仍可自动解读。改过后按手动命令处理 |
| 开始输入下一条命令 | 上一条注释收起，`Tab` 继续用于 Shell 补全。迟到的回复不会覆盖输入 |
| 只想了解一部分内容 | 选中文字，回到空提示符按 `Tab`，或点底栏「解读」。只取选区内的输出。选区完全属于本次结果时才附上对应命令 |

命令执行前仍可点「解释命令」或按 `⌘ E` 查看参数和风险，回车仍只执行原建议。结果解读无需组合键，也无需打开自动诊断。提示、等待状态和回答都以灰绿色 `#` 注释显示。短注释跟在最后一行有效输出后面，空间不足时换行。悬停可查看范围，较长的回答可展开「查看详情」。点击注释外或按 `Esc` 收起，查看结果时单独回车也只收起。注释不会写入 Shell、命令历史或最近问答。

在同一窗格直接追问，例如「够放 80 GiB 的备份吗」。对于已确认并自动解读的 AI 命令或脚本，提问时可展开查看最近 15 分钟内最多 3 份筛选结果，点「移除结果」可停止附带这些片段。要一并清除之前的问答，请点「最近问答 → 清空对话」。手动命令或选区的解读不会自动带入。选择「引用刚才的结论」可只附加一次脱敏结论。详见[追问执行结果](docs/build41.md)。

**哪些内容会发给模型？** 显示手动解读提示不会请求模型。主动解读或确认「执行并解读」后，应用最多提取本次可见输出的末尾或所选文字 80 行、6 KiB，可确定且通过筛选时，会一并发送对应的命令和退出码。自动解读还会带上本次提问和补充条件。不会用历史中的其他命令补全上下文。没有输出时会区分「正常退出」和「已经达到目标」。解读可能产生额外费用。

若只返回一个 IP，例如 `192.0.2.37`，应用在本地直接给出「IPv4 地址是 192.0.2.37。」多个地址会去重列出。混合输出中识别出的 IP 先用编号替换，回复中的编号在本机还原。检测到疑似凭据或隐藏文字时阻止发送。筛选无法涵盖所有业务秘密，敏感任务请手动输入并避免解读。

普通 SSH 需要识别到建议的回显和下一个空提示符。复杂提示符、窗口大小改变或切换会话可能导致无法自动解读。此时请选中所需范围并点底栏「解读」。

#### 开启自动诊断

普通命令先由 Shell 执行。遇到 `command not found` 时，自动诊断可以把脱敏摘要交给 AI。对于 Shell 历史中调出的「占用了多少内存」，若返回 127 且提示未找到命令，模型会收到「查询内存占用」这一类别。它可以结合上文询问要看哪个进程或给出一条建议，执行前仍需你按回车。能直接识别的提问无需开启自动诊断。

打开「齿轮 → 设置 → 模型与终端」，勾选「允许 AI 自动分析命令错误」并点「保存并使用」。**默认关闭。** 需要本地 Shell 集成能识别本次命令与退出状态。请新建个人 SSH 连接，底栏显示「自动诊断」后可试试将 `docker ps` 误写成 `doker ps`。开启后新 SSH 终端会请求启动 Bash，加载远端 `~/.bashrc`，不改写远端配置。仅支持普通交互式 Bash 的主机适合此选项。若服务器不允许 SSH exec、需要其他登录 Shell 或没有 Bash，请关闭该选项再重连。

- 提问会附带可用的系统、架构、Shell 版本、权限和目录类别。未开启集成的 SSH 会话只能提供连接类型。最近六轮问答限当前终端和同一模型配置，随时可以清空。
- 开启诊断后，应用根据你刚提交的命令和退出码选择是否请求 AI。它发送已识别的程序与常见参数、退出码、匹配到的错误类别。其他参数隐藏。比如「权限不足」，不会附上包含用户名和完整路径的原始报错。敏感命令、用户中断、部分正常的非零结果会跳过。
- 采纳带有原问题的建议后，只解读一次结果。不会再为同一步发起自动诊断。每一步都需要你确认，切换会话、断线或取消不会重放。自动诊断会产生额外模型请求和可能的费用。
- 自动诊断不会发送终端原文、SSH 登录信息、模型密钥、环境变量或命令历史。提问时请勿粘贴秘密。输出和模型建议均不可信，着色不表示命令安全。设计依据见[终端 AI 交互调研](docs/terminal-ai-interaction.md)。

## 试用交互原型

如已有单文件预览，直接用现代浏览器打开 HTML 即可。也可用 Node.js 24 和 npm 从仓库根目录构建。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop run offline
```

打开 `apps/desktop/dist-offline/index.html`。这份文件可以单独复制，运行时无需联网、安装 Rust 或启动后台。主机、文件、数据表、命令输出、资源指标和 AI 回答均由页面模拟。请勿输入真实凭据或敏感内容。刷新后会话重置，允许本机存储时保留预置主机的脱敏命令记录。

默认只显示一条标签栏和一个终端。可以按以下顺序试用。

1. 点击标签栏的「＋」或按 Ctrl / ⌘ K，选择本地终端、远程主机、文件传送或数据库管理。远程主机和文件传送使用同一份主机列表。重复选择同一主机可以打开独立会话。文件标签可模拟上传和下载，数据库标签可浏览表结构和查询示例数据。设置与帮助从右上角齿轮打开。
2. 把 `api-prod-02` 标签拖到 `web-prod-01` 右边缘，看到分屏预览后松手。再把本地终端拖到右侧窗格下边缘，可同时观察三个窗口。拖动分隔线调整比例，双击均分。双击标签放大或还原。拖动终端底部手柄回标签栏收起一个窗格，或从右上角齿轮菜单选择“合并为标签”。标签太多时可横滑、左右拖动或使用滚轮。
3. 在终端提示符后依次输入 `docker ps`、`docker ps 是什么意思`、`history`。命令显示 `$` 或 `%`，提问显示紫色 `✦`。问答临时显示，按 Esc 收起，历史只保留命令。原型采用本地规则分类。可以点击提示符切换本次用途，用 `?` 开头明确提问，或用 Ctrl / ⌘ Enter 按命令提交。
   也可以输入 `docker ps -a | grep -i "web"`，观察命令名、子命令、选项、管道和字符串的实时配色。历史、AI 建议和手册步骤沿用相同配色。高亮只帮助阅读，原型不会真正执行 Shell 管道。
4. 在 `web-prod-01` 执行 `pwd`，从「＋」打开同一主机的第二个终端，执行 `uptime`。点击第二个终端右上角的时钟图标。“本次会话”只显示 `uptime`，“这台主机”还可以找到 `pwd`。“Shell 历史”单独展示这个会话的模拟 `history`。可按命令或目录搜索、复制、回填，回填后按回车才运行。
5. 输入 `? 检查磁盘空间`，点“填入终端”，按回车运行 `df -h`。再问“看看内存”，点“模拟执行”核对会话后确认。成功采纳的示例命令按会话自动汇入手册草稿。输入“保存为手册”或从右上角齿轮菜单打开“操作手册”，审阅后命名保存。可以选 `staging-01` 查看换机回放效果。
6. 需要复用手工操作时，在 `web-prod-01` 的文件标签中上传示例文件 `app.tar.gz`，回到对应终端输入 `ls -la`。在右上角齿轮菜单打开“任务记录”，点“选取步骤”，选中同一主机的传输和命令，按执行顺序整理成手册。

预置主机各自保留最近 300 条本机记录，可在“这台主机”下清空。完整保存的范围限于已知示例命令，其他参数和未知内容会隐藏。记录不含输出、AI 对话或未执行的建议。临时添加的主机及浏览器禁用存储时的记录仅在当前页面有效。离线 HTML 的本机存储取决于浏览器和文件位置。

### 数据库工作区

下面的示例适用于离线原型和浏览器。使用真实服务请参阅[桌面数据库工作区](docs/database.md)。

1. 点击「＋ → 数据库管理」。左侧展开 `ops → public → 表`，点击 `services` 查看数据，点表名前的箭头查看字段。可以搜索库、表和字段，拖动分隔线调整宽度。窄窗格用左上角按钮展开对象树。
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

1. 在同一个下拉框里选择“自定义服务”，选接口格式，输入 `https://gateway.example.com/v1`。输入或粘贴任意非空测试值，例如 `demo`。演示设置仅保留是否填写的标记，不保存或发送原文，请勿使用真实密钥。地址为 `localhost`、`127.0.0.1` 或 `[::1]` 时可留空。切换提供商或修改服务器地址时会清空密钥框。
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

[无头快速上手](docs/headless-quickstart.md)介绍 Linux 和 Windows 上用 `zterminald --headless` 启动认证服务、用 `zterminald --maintain` 在可信系统终端管理主机和批准手册，以及给助手配置 CLI 和 MCP。下方无参数示例仅检查版本。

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

打开「齿轮 → 设置 → 受管助手可访问的主机」，应看到上传身份对应的一台主机和两项权限。可搜索别名、主机 ID 或环境，点刷新立即复查。窗口打开期间每 5 秒复查，断线后清空。普通 Tauri 启动没有授权通道，浏览器与离线 HTML 仅提供演示。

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

本节专指受管主机。个人 SSH 不需要另启服务。Windows 的 SID 配置与无桌面录入方式见[无头快速上手](docs/headless-quickstart.md)。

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
| 独立认证账号，示例 UID 12001 | 新环境启动 `zterminald --headless 12002`。旧版用户要访问 Secret Service 保护的数据时，在自己的 D-Bus 会话解锁密钥库并启动 `zterminald --owner-service 12002`。参数为维护者 UID，两个模式使用不同的主机库 |
| 维护者桌面账号，示例 UID 12002 | 从可信启动环境运行 `ZTERMINAL_AUTH_UID=12001 zterminal-desktop`。环境变量固定认证服务的 UID |
| 助手账号 | 使用第三个受限账号，不共享桌面、会话总线、凭据文件、启动配置和管理员权限。助手与维护者共用同一 UID 时，上述隔离不成立 |

1. 打开「＋ → 远程主机 → 受管主机 → 新建 SSH 主机」，输入名称、环境、地址、端口和登录账号。直接在表单填写密码，或选择 Ed25519 私钥。
2. 选「保存并连接」或「验证并保存」。原生窗口会询问是否信任这台服务器。可向管理员确认 SHA-256 指纹，或在可信的服务器控制台运行 `ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub` 查看 Ed25519 主机指纹。无法确认时请选择取消。
3. 使用私钥时按提示选择未加密的 OpenSSH Ed25519 私钥。重新握手匹配且登录成功才保存。编辑受管主机需重新提供凭据，维护者界面无法读回受管服务保存的密码。
4. 可以按名称、地址、账号或环境查找主机。「测试连接」使用已保存的指纹与凭据，登录完成即断开。若指纹变化，停止登录并独立核实原因。「删除」会一并删除该记录中的凭据，导入时选取的原始私钥文件仍由维护者保管。

新模式把主密钥与加密快照保存在认证账号自己的 `~/.zterminal-headless/12002`，不依赖图形界面或密钥库。旧模式下认证账号在 `$XDG_DATA_HOME/zterminal/hosts-<桌面 UID>.zt` 保存加密快照，未设置数据目录时使用 `~/.local/share`。主密钥保存在该账号的系统密钥库中。锁定后需要在认证账号解锁，主密钥丢失时单凭快照无法恢复。详见[认证适配器](apps/daemon/src/adapters/README.md)。

**保存受管主机不会授权助手。** 在「齿轮 → 设置 → 受管主机授权」选择目标并新建授权。也可在「＋ → 远程主机」找到目标，点「助手授权 → 新建授权」。同机时选择助手账号，跨机时选择执行机的 SSH 接收账号。设置操作和有效期，再在系统窗口核对并确认。也可继续使用 `zterminal access`。编辑并保存、轮换凭据或删除主机都会撤销该主机的所有助手权限。

## 三个平台的本地终端

使用[桌面构建命令](#启动桌面开发环境)生成打包版。启动时只打开一个真实本地终端。「＋ → 本地终端」直接新建独立会话，两种入口均无需再次确认或启动后台。Shell 以当前桌面账号在用户主目录启动。需要模拟终端时请使用单文件离线原型。

| 系统 | 启动程序 | 验证范围 |
| --- | --- | --- |
| Linux x86_64 | `/bin/bash` | 打包版已在隔离桌面实测。Bash 5 默认高亮，应用历史按会话开启，另支持 SSH 与 SFTP |
| Windows x64 | 系统自带的 Windows PowerShell | [安装包及便携版](docs/build34.md)需要 Windows 10 1809 或更高版本的 ConPTY 及 WebView2 运行时。从 `zterminal-desktop.exe` 打开桌面，`zterminal.exe` 用于 CLI。解压后将 `WebView2Loader.dll` 保留在程序旁边 |
| macOS Apple 芯片与 Intel | `/bin/zsh -l -i` | 提供 arm64 与 x86_64 分包。底栏显示 zsh 启动架构，ZLE 为正在编辑的命令着色 |

在 macOS 输入 `ls -lah ./`，可观察命令、选项和路径的不同颜色。zsh 使用临时启动文件接入行编辑器，不改写用户配置，不需要安装插件。已有 zsh-syntax-highlighting 或 fast-syntax-highlighting 插件时优先使用原有配色。高亮只用于阅读，不向应用历史或模型发送输入。zsh 自身的历史设置仍然生效。

三端都能使用[个人 SSH 与文件传送](#个人主机与文件传送)。Windows 使用 PSReadLine 和提示符集成。若宿主不保留命令边界，自动历史和结果解读会受限。Windows 和 Mac 新版仍需在真机测试系统选择器、中文、复制粘贴、窗口缩放、Ctrl+C 和多会话关闭。

## Linux 真实终端和文件

按上文构建并打开 Linux 桌面安装版。网页、离线 HTML 和 `tauri dev` 不提供真实终端。请先用隔离的测试账号和非生产主机试用。下表中的 SSH、文件和任务指受管主机。个人文件双栏与目录传送见[个人主机](#个人主机与文件传送)。

| 入口 | 试用步骤 |
| --- | --- |
| ＋ → 本地终端 | 在桌面账号主目录中直接打开交互式 Bash。无需启动认证服务。会读取该账号的 Bash 配置，Shell 自己的历史设置仍然生效 |
| ＋ → 远程主机 → 连接 | 确认名称、环境、账号和端口。服务按已保存的配置连接，需要服务器允许 PTY 和 Shell。轮换凭据或删除主机会断开旧终端 |
| ＋ → 文件传送 → 传送文件 | 在地址栏输入路径按回车跳转，可前进、后退、返回上级、刷新和翻页。右键可复制远程路径或按原流程下载并校验。目录优先，每页最多 96 项，筛选和列排序仅限本页。名称不安全或扫描触及上限时会提示，不能进入软链接。每次读目录都会重新验证主机 |
| 文件 → 上传文件 | 进入可信的专用目录，通过系统窗口选择或直接拖入一个本地普通文件。在系统窗口核对两端路径、字节数和 SHA-256 后确认。底栏可查看阶段、进度和请求取消。中断后可选择原文件续传或取消清理 |
| 文件 → 下载 | 输入事先从可信来源获得的 64 位 SHA-256，确认后暂存。成功后点「保存到本地」，选择当前账号独占、权限为 `0700` 的目录和新文件名。暂存最多保留 15 分钟，领取一次后失效 |
| 齿轮 → 任务记录 → 后台任务 | 文件标签关闭后可查看已接收的传输、取消运行中的任务、续传或领取。单文件最多 1 GiB，双向均禁止覆盖。连接异常时先核对原任务，避免重复提交 |

拖动标签到另一个窗格的边缘分屏，在两边分别输入 `whoami`、`pwd` 和 `stty size` 检查身份与窗口尺寸。切换标签保留原会话，关闭标签或退出应用会释放交互连接。断开不保证远端作业已停止。右上角的「真实终端」和底栏的 SSH 或 PTY 标记用于区分真实目标与示例。键盘输入直接交给 Shell，Ctrl+K 等快捷键也由 Shell 处理。输入自然语言时，请在看到「✦ 提问」后按回车，或按 Ctrl Shift I 主动提问。按键不会写进手册。采纳 AI 命令后自动解读或手动请求解读时，应用会发送[筛选后的片段](#结果旁的灰绿色注释)。主动开启本次历史后，可从筛选后的命令记录整理[本机操作手册](docs/build23.md)。

### 命令历史、高亮与重连

1. 本地 Bash 默认高亮，应用历史默认关闭。点击终端右上角的时钟，选择「本次会话 → 启用本次历史」，确认后开始保存。SSH 需要在核对目标的原生窗口勾选「使用 Bash 5 高亮命令，并在本机保存筛选后的历史」。两端的高亮都需要 `/bin/bash` 5、`/dev/fd` 以及兼容的启动配置。远端还要允许 PTY 和固定的 Bash 启动请求。不会改写服务器的启动文件。原来的登录 Shell 仍可通过取消勾选使用。
2. 看到底栏「Bash · 历史」后，输入 `ls -lah ./`，观察命令、选项和路径的颜色。试着运行 `pwd` 和 `false`，点击终端右上角的历史图标，搜索命令或目录，查看完成时间、执行前的工作目录与退出码。切换「这台主机」可查看相同登录身份的其他会话。
3. 可以复制或填入保留完整内容的命令。请在空白的 Bash 提示符下使用回填，需启用 Readline 的括号粘贴模式。已有输入时先自行清空。填入后仍需按回车。「Shell 历史」只列出本次集成识别到的、经过筛选的 Bash 编号与命令，不会自动运行 `history` 或导入历史文件。清空本机记录不改动 Shell 历史、任务或审计。
4. 断开后可保留当前屏幕查看结果。「重新连接」会再次请你核对目标，并新建 SSH 会话，不恢复原进程、目录或未提交的输入，也不会重发命令。远端进程可能仍在运行，请先核对实际状态。

**记录范围。** 仅记录由 Bash 标记、可确认提交且已回到提示符的单行命令。前导空格、禁用 Bash 历史、交互程序内部输入、缺少边界、跨行及重排后坐标不可靠的内容会跳过。没有返回提示符的命令可能缺失。保留常用查询命令及限定形式的参数，其他内容显示 `…` 并禁用回填。该筛选不能识别所有路径中的秘密，处理私密内容时请使用未启用本机历史的会话。Shell 本身的历史策略仍由用户管理。

每个目标和登录身份最多保留 300 条。Linux 桌面数据目录 `$XDG_DATA_HOME/io.github.aofengdaxia.zterminal/history-v1` 默认位于 `~/.local/share` 下，目录仅桌面账号可访问。记录使用 AES-256-GCM 加密，独立的本机密钥也在该目录中。此保护不能抵御获得整个桌面账号或数据目录的程序。受管 SSH 凭据在独立的认证账号下。历史功能不向 CLI、MCP 或模型开放。

## Linux 和 Windows 无头任务

先阅读[无头快速上手](docs/headless-quickstart.md)。助手与执行机在同一台机器时，按账号分别设置服务和暂存目录。如果助手在另一台机器上，使用[跨机配对](docs/paired-executor.md)。部署各组件时请选择助手可执行、不可写的可信位置。

| 入口 | 操作 |
| --- | --- |
| 维护者桌面 | 「＋ → 远程主机 → 助手授权」按主机查看、创建和撤销权限。「齿轮 → 任务记录 → 后台任务」查看真实执行结果 |
| 维护者 CLI | `zterminal access list` 核对目标，`grant-check`、`grant-logs`、`grant-upload` 和 `grant-download` 分开授权，`revoke` 撤销。`tasks`、`output`、`stop` 管理任务，`archive` 归档，`audit` 查询[审计记录](docs/headless-tasks.md#6-维护者查看审计) |
| 助手 CLI | `zterminal hosts list` 查看范围。`zterminal tasks check` 提交检查，`read-logs` 读取日志，`output --follow` 跟随输出，`upload` 上传，`deliver` 上传并检查，`resume` 续传上传，`resume-download` 续传下载，`download` 下载，`fetch` 领取，`get` 或 `lookup` 查询，`cancel` 请求取消 |
| 助手 MCP | 设置 `ZTERMINAL_TASK_UID` 或 Windows 的 `ZTERMINAL_TASK_SID` 后可提交检查、读取指定日志、按游标读取输出、查询及取消任务。`ZTERMINAL_UPLOAD_DIR` 启用上传、交付和续传，`ZTERMINAL_DOWNLOAD_DIR` 启用下载与领取 |
| 受管手册 | 助手用 `zterminal doctor` 和 `zterminal runbook preview` 核对计划。若需要批准，用 `request` 提交，再由维护者 `zterminald --maintain review` 核对。执行用 `run`。MCP 对应 `zterminal_inspect` 和 `zterminal_runbook` |
| 隔离验证 | `bash tests/openssh/run.sh` 测试真实 OpenSSH、SFTP、UID 隔离与重启。可选用 Codex 和 Claude Code 原生客户端在锁定的虚拟桌面下验证 |

助手仅可运行维护者批准的程序和固定参数、[读取指定日志](docs/headless-tasks.md#读取指定日志)，以及按摘要、大小和远端路径批准的双向单文件传输。上限为 1 GiB，禁止覆盖。[下载](docs/headless-tasks.md#下载与领取)需在暂存到期前领取。[断线后先查原任务](docs/headless-tasks.md#断线后先查原任务)，续传上传需在发布前中断且尚未进入清理。下载可在保留期内核对前缀后继续，重启丢失暂存时从头下载。结果未知时人工核实。锁屏时机器需保持唤醒，认证服务需保持运行。详见[验收记录](docs/roadmap.md#p02-无头任务验收)。

## 试用真实本地终端

**仅在隔离的 Linux 开发环境中运行。** 实验启动当前系统用户的真实 Bash。工作目录和 HOME 为临时目录，退出后清理，禁用 Bash 历史文件。Shell 仍有该用户的文件与网络权限。请勿输入凭据或运行不可信命令。

需要 Rust、Node.js 24、`/bin/bash` 和系统 Chromium。浏览器默认路径为 `/usr/bin/chromium`，可通过 `CHROMIUM_PATH` 指定。最后一条命令需要图形桌面。

```sh
npm --prefix apps/desktop ci
cargo build --locked -p zterminald --example pty_probe
npm --prefix apps/desktop run test:pty
npm --prefix apps/desktop run lab:pty
```

试着输入 `echo 你好`，调整窗口后用 `stty size` 核对行列，运行 `sleep 30` 后按 Ctrl+C，再用 `exit 7` 核对退出码。此实验通过独立进程管道连接 xterm.js 和 PTY，不需要启动后台。交互实验默认不启用历史和高亮。`test:pty` 另外用测试专用的临时 Bash 启动配置验证命令边界、高亮、敏感输入和回填，记录仅留在测试页面内。实验不连接 AI、MCP 或离线原型。

## 启动桌面开发环境

使用 Node.js 24、npm 和 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。Linux 需要 GTK 3、WebKitGTK 4.1 等开发库。从仓库根目录运行以下命令。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop run tauri -- dev
```

Tauri 会启动 Vite 并打开交互原型。要验证真实通信，另行启动 `zterminald`，打开“设置 → 本机服务”查询版本。只开发界面时运行 `npm --prefix apps/desktop run dev`，浏览器预览不会连接后台。两种模式共用 `127.0.0.1:1420`，一次启动一种即可。

只检查前端可运行 `npm --prefix apps/desktop run build`。构建本机调试版可运行 `npm --prefix apps/desktop run tauri -- build --debug --no-bundle`。其他检查与代码归属见 [AGENTS.md](AGENTS.md)。

### 制作 macOS 桌面包

先构建前端，再为所需的 `aarch64-apple-darwin` 和 `x86_64-apple-darwin` 目标分别构建根工作区的 `zterminal-mcp` 和启用 `tauri/custom-protocol` 的桌面 release。执行 [macOS 打包脚本](apps/desktop/scripts/macos-package.py) 时提供 `--icon`、`--notices`、`--output` 和签名选项。加 `--arch split` 分别生成 Apple 芯片和 Intel 安装包，也可指定 `--arch arm64` 或 `--arch x86_64` 只打一个。省略时生成通用包。仅当需要额外的命令行包时才构建 `zterminal` 与 `zterminal-bridge` 并传入 `--extras --client-notices /path/to/client-notices.txt`。

### 制作 Linux x86_64 包

安装桌面构建依赖、`desktop-file-utils`、`dpkg-dev` 与 `binutils`。在仓库根目录完成 `npm --prefix apps/desktop ci` 后，准备与本次依赖版本匹配的桌面完整第三方声明。

```sh
npm --prefix apps/desktop run build
cargo build --workspace --locked --release
cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --release --features tauri/custom-protocol
bash apps/desktop/scripts/linux-package.sh /tmp/zterminal-out /path/to/desktop-notices.txt
```

[打包脚本](apps/desktop/scripts/linux-package.sh)默认只生成桌面 `.deb`。如需另外生成便携与无头工具压缩包，在脚本名后加 `--extras`，并在所有参数末尾提供无头工具的声明文件。默认取两个 Cargo 项目的 `target/release`，自定义目录可设置 `ZT_HEADLESS_BIN` 和 `ZT_DESKTOP_BIN`。脚本检查架构与 glibc 符号版本，生成启动器和二进制校验清单。只需无头程序时，可单独运行根工作区的 `cargo build --workspace --locked --release`，不需要 GTK、Node.js 或 WebKitGTK。

### 制作 Windows x64 包

Windows 本机构建可运行 `npm --prefix apps/desktop run tauri -- build --no-bundle`。本次交叉构建使用 Rust 的 `x86_64-pc-windows-gnu` 目标、MinGW-w64 和 NSIS 3.11。完成前端构建后，从仓库根目录运行以下命令。

```sh
cargo build --workspace --locked --release --target x86_64-pc-windows-gnu
cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --release \
  --target x86_64-pc-windows-gnu --features tauri/custom-protocol
```

使用 Python 3.10 或更新版本和 NSIS 生成桌面安装版。准备与构建版本匹配的 Microsoft.Web.WebView2 SDK 原始 `.nupkg` 和完整第三方声明。脚本按文件名收集程序，核对 x64 和加载器原始字节。需要额外的便携版和无头工具压缩包时，加 `--extras --headless-notices /path/to/headless-notices.txt`。

```sh
python3 apps/desktop/scripts/windows-package.py \
  --bin target/x86_64-pc-windows-gnu/release \
  --desktop apps/desktop/src-tauri/target/x86_64-pc-windows-gnu/release \
  --webview2-sdk /path/to/sdk.nupkg --notices /path/to/desktop-notices.txt \
  --output /tmp/zterminal-out
```

如需手工打包，将桌面目标目录的 `zterminal-desktop.exe` 与根工作区生成的 `zterminal.exe`、`zterminald.exe`、`zterminal-bridge.exe`、`zterminal-mcp.exe` 放到独立的打包目录。保留五个程序原名。同时放入同版本的 `WebView2Loader.dll` 和对应 Microsoft.Web.WebView2 SDK 的 `LICENSE.txt`、`NOTICE.txt`（分别重命名为 `WebView2-LICENSE.txt`、`WebView2-NOTICE.txt`）。将仓库根目录的 `LICENSE` 复制为 `LICENSE.txt`，加入使用说明 `README.txt` 与第三方声明 `THIRD_PARTY_NOTICES.txt`。检查这十一个文件后，将整个目录压缩为便携包。安装版使用相同内容。以指向打包目录的绝对路径 `PAYLOAD` 和输出文件路径 `SETUP` 为例，在 Bash 下运行以下命令。

```sh
makensis -INPUTCHARSET UTF8 -DVERSION=0.1.0 -DBUILD=34 \
  -DSIZE_KB="$(du -sk "$PAYLOAD" | cut -f1)" \
  -DAPP_ICON="$PWD/apps/desktop/src-tauri/icons/icon.ico" \
  -DPAYLOAD="$PAYLOAD" -DOUTPUT="$SETUP" apps/desktop/scripts/windows-installer.nsi
```

安装程序只写当前用户的应用目录、开始菜单和卸载项。静默安装参数为 `/S`。返回码 `2` 表示未检测到 WebView2 运行时，`3` 表示 Windows 版本太旧，`4` 表示安装目录与已有安装记录不匹配。应用和安装包签名须另外处理。

## 仓库布局

```text
apps/
  daemon/                 zterminald 后台
    examples/pty_probe.rs Linux 本地 PTY 实验
  cli/                    zterminal 命令行
  mcp/                    zterminal-mcp stdio 服务
  bridge/                 zterminal-bridge 配对、本机代理和强制接收命令
  desktop/
    lab/                  独立 xterm.js 实验和浏览器测试
    src/                  React、TypeScript、xterm.js
      preview/            交互原型组件和内存示例数据
    src-tauri/            Tauri 2 Rust 桥，独立 Cargo 工程
crates/
  protocol/               共享请求与响应
  core/                   后台请求处理与业务规则
  ipc/                    本机通信与受限任务流
  ssh/                    共用 SSH 传输和主机验证
  shell/                  本地和 SSH 共用的固定 Bash 启动脚本
scripts/discovery-lab.mjs Linux 测试身份与授权启动器
tests/                    跨进程测试
docs/                     产品、架构与开发决策
```

[MIT 许可证](LICENSE)
