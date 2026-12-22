# 无头任务、文件与审计

新用户先看[无头快速上手](headless-quickstart.md)。本页的命令与 UID 示例使用 Linux。Windows 的服务改用 `--headless 维护者SID --assistant-sid 助手SID`、助手使用 `ZTERMINAL_TASK_SID`，维护者使用 `ZTERMINAL_AUTH_SID` 和 `ZTERMINAL_ASSISTANT_SID`，授权时将 `--uid` 换成 `--assistant-sid`。本机文件目录和管道分别校验账号权限，Windows 不需要 D-Bus 或 WebView2。

Build 35 可以从 CLI 或 MCP 发起已批准的固定检查、受限日志读取和单文件 SFTP 上传或下载。退出客户端后可以继续查询、跟随输出、领取下载、请求取消或恢复中断的上传或下载。维护者可通过 CLI 或 Linux 桌面发放和撤销授权、管理任务并归档审计记录。系统需要保持唤醒，认证账号的 Secret Service、密钥库和服务进程需要持续可用。

本页描述同机使用。其他机器上的助手请看[配对执行机](paired-executor.md)。两种方式均可用 `zterminal tasks deliver --host "$HOST" --scope config-v1 --check-scope verify-v1 --file '配置 样例.conf' --request-id release-42 --wait --json` 或 MCP `zterminal_deliver` 一次提交上传和固定检查。需同一助手对同一目标持有两项授权。主 ID 取回两步结果，`check.id` 用于取检查输出。授权上传可以选择本机审核文件或独立核实的 `--bytes` 和 `--sha256`。两种方式互斥。

提交前可以用 `zterminal doctor --json` 或 MCP `zterminal_inspect` 核对各动作的 `readiness`。全局 `ready` 需要至少一项有效授权且对应通道可用。公开服务和没有可用操作的自检返回 `ready=false`，CLI 退出码为 5。`target_checked=false` 表示没有建立目标 SSH 连接。仍需核对选定主机、作用域、到期时间与审批状态。

## 1. 在隔离环境复测

从仓库根目录运行，需要 Linux、Rust 工具链和 Docker。脚本使用独立的内部网络，无外部端口和宿主机密钥挂载。Docker 构建阶段会安装发行版依赖。用例结束后清理两台容器和网络。

```sh
bash tests/openssh/run.sh
ZTERMINAL_TEST_GIB=1 bash tests/openssh/run.sh
```

第一条命令测试 32 MiB 加 19 字节的文件。测试中会在写入时重启服务，故意破坏临时文件，随后恢复 131109 字节的正确前缀。还会限制一次 SFTP 会话的写入量，验证重新连接后可以取消并清理。下载用例覆盖退出后领取、校验失败、取消、撤权和禁止覆盖。第二条命令额外上传 1 GiB 文件，再由单独授权的检查账号下载。目标容器逐字节核对文件，接收账号独立计算 SHA-256。执行前请为 Docker 数据目录预留数 GiB 可用空间。

如本机有可信、与容器架构匹配的 Linux 原生可执行文件，可选用下列环境变量增加真实客户端验证。传入可执行文件的绝对路径，脚本会把它复制进一次性客户端容器。可以只指定其中一个。不要传入依赖宿主机 Node 模块的启动包装脚本。

```sh
ZTERMINAL_TEST_CODEX=/path/to/codex \
ZTERMINAL_TEST_CLAUDE=/path/to/claude \
bash tests/openssh/run.sh
```

扩展测试在 Xvfb 内锁定临时桌面，验证调用前后 i3lock 持有键盘。Codex app-server 通过本地 MCP 列主机、提交检查、读取受限日志并查询结果，Claude Code 通过 `claude mcp list` 做连接检查。客户端只使用容器内的临时配置，无模型请求。

## 2. 准备主机和账号

按[无头快速上手](headless-quickstart.md)保存一台测试主机，核实后端主机公钥。用 `cargo build --locked` 构建 CLI、MCP 和后台，将二进制安装到助手不可写的可信目录。以下 UID 和路径是示例。

| 身份 | 示例 UID | 权限 |
| --- | --- | --- |
| 认证服务 | 12001 | 持有私有密钥和加密快照，运行 `zterminald --headless 12002` |
| 维护者 | 12002 | 在桌面管理主机，通过「助手授权」或 `zterminal access` 发放及撤销授权 |
| 上传助手 | 12003 | 读取自己的待传文件，提交已核准内容 |
| 检查助手 | 12005 | 运行服务器上的固定检查，经单独授权后下载指定文件 |

所有进程在同一 Linux 网络命名空间运行。助手不能使用 root、sudo、Docker 管理权，不能控制服务或维护者的启动文件、原生桌面和会话总线。**同一个 UID 下的所有客户端共享权限**。要让 Codex 与 Claude Code 分权，需要分别运行在不同系统账号中。进程名和 MCP 客户端名不作为身份依据。

在远端为上传准备专用目录，确保上层目录及目标目录不会被其他进程替换。检查脚本由受信任的管理员安装，不能由上传账号修改。脚本只打印适合提供给助手的诊断结果。应在远端限制 SSH 账号、脚本和 SFTP 目录的实际权限。

## 3. 维护者显式授权

### 在 Linux 桌面授权

在已配置认证服务的 Linux 安装版中，进入「设置 → 受管主机授权」，选择目标主机。也可从「＋ → 远程主机」进入该主机的「助手授权」。这里显示真实有效的任务授权，与「授权主机」中的发现实验相互独立。浏览器和离线预览没有此入口。

1. 核对主机名称、环境、登录账号、地址及端口，点击「新建授权」。
2. 同机时选择运行 Codex 或 Claude Code 的独立 Linux 账号。跨机时选择执行机上接收该受限公钥的 SSH 账号。下拉框列出本地 `/etc/passwd` 中 UID 为 1000–60000 的候选账号，排除维护者和认证服务。可用「手动填写 UID」指定其他受限账号。手填时先通过 `id -u 账号名` 核实对应关系，系统按 UID 授权，不校验手填账号是否存在。账号回收前应先撤权。
3. 选择一种操作并设置便于助手识别的操作标识，例如 `config-check`。标识限 1–64 个英文字母、数字、点、短横线或下划线，不要写入秘密。一次授权只允许一种操作。

| 操作 | 维护者核对的内容 |
| --- | --- |
| 固定检查 | 远端程序绝对路径、固定参数和可选工作目录。助手用操作标识引用，不能追加参数。请确保脚本不能被助手改写，输出可以交给助手 |
| 读取日志 | 已脱敏的 UTF-8 诊断日志绝对路径与末尾行数。每次最多 100 行、8 KiB 文本，不能附带命令或选择其他文件 |
| 上传文件 | 填写远端目标文件绝对路径，点击「选择已审核的本地副本」。系统选择器读取文件并计算字节数和 SHA-256。文件在另一台机器上时，点击「核对异机文件摘要」，在原生窗口输入独立审核过的字节数与 SHA-256。授权不会把本地副本交给助手，需另行准备同一内容的待传文件 |
| 下载文件 | 填写远端源文件绝对路径。可以通过本地副本计算大小和摘要，也可手动填写可信来源的字节数与 64 位十六进制 SHA-256 |

**确认与复查**

1. 设置有效期和单次超时。桌面有效期为 1–1440 分钟，默认 60 分钟。检查和日志默认 30 秒，传输默认 600 秒。点击「核对并授权」，在系统窗口再次核对主机指纹、助手 UID、操作范围和时限，选择「确认授权」。取消不会写入授权，确认不会立即执行任务。
2. 授权生效后，在助手账号下用 `zterminal hosts list --json` 或 `zterminal_list_hosts` 核对主机与操作标识。同一 MCP 进程可直接查询。授权列表每 5 秒复查，也可手动刷新。展开「查看授权范围」可核对路径、摘要、授权 ID 和超时。
3. 需要终止授权时，在对应条目点击「撤销」，核对系统窗口后确认。仅该授权受影响。已开始的远端进程可能继续运行，已领取的本地副本不会被收回。权限变更和任务事件可在「审计记录」中查询。

若在授权过程中编辑并保存了主机或轮换凭据，原页面的确认会失效。刷新后重新核对目标。请同步升级桌面与认证服务。同一权限已在桌面批准时，可跳过以下 CLI 授权步骤。

### 在 CLI 授权

在维护者账号下指定认证服务的 UID。先查看主机 ID，将下方占位值换成维护者核对的目标。主机别名不会被自动解析为目标。

```sh
export ZTERMINAL_AUTH_UID=12001
zterminal access list --json
HOST_ID='replace-with-the-saved-id'

zterminal access grant-check --host "$HOST_ID" --uid 12005 \
  --scope config-check --program /usr/local/bin/config-check \
  --ttl 3600 --timeout 30 --json

zterminal access grant-upload --host "$HOST_ID" --uid 12003 \
  --scope orders-inbox --file "$HOME/reviewed/配置 样例.conf" \
  --destination '/srv/orders/inbox/配置 样例.conf' \
  --ttl 3600 --timeout 600 --json

# 以已审核的本地副本为准，批准检查账号取回远端同一份配置
REVIEWED="$HOME/reviewed/配置 样例.conf"
SIZE=$(stat -c %s -- "$REVIEWED")
DIGEST=$(sha256sum < "$REVIEWED" | cut -d ' ' -f 1)
zterminal access grant-download --host "$HOST_ID" --uid 12005 \
  --scope orders-readback --source '/srv/orders/inbox/配置 样例.conf' \
  --bytes "$SIZE" --sha256 "$DIGEST" --json
```

- `--program` 只接受单个绝对可执行路径，无参数、重定向或管道。复杂操作写入由维护者审核的脚本。
- `--file` 是维护者已审核的本地副本，CLI 计算大小和 SHA-256，授权绑定该内容及远程绝对路径。需另行将同一份待传文件放入上传账号的暂存目录。正文不写入授权记录或 MCP 消息。
- `--source` 是远端普通文件的规范绝对路径。下载批准还需要可信来源提供的字节数与 SHA-256。助手不能修改远端路径，文件变化后需要重新审核。仅授权可以交给该账号的数据。领取后，此账号下的其他进程也能读取本地副本。
- `--ttl` 以秒计，范围 1–86400。`--timeout` 限制单次远程尝试的秒数，其中登录阶段最多 10 秒。检查和日志默认 30，范围 1–300。传输默认 600，范围 1–3600，上传需留出完整回读时间。续传不会延长授权有效期。授权允许同一账号在批准范围内多次提交，禁止覆盖。要替换现有批准，先撤销原授权。
- 保存返回的 `grant.id`。`zterminal access revoke <授权ID> --json` 撤销单条授权。编辑并重新验证主机、轮换凭据或删除主机会撤销该主机全部授权。撤权中断本地连接，不能保证远程已启动的程序已经停止。

### 手册与逐次批准

授权检查可用 `--arg=-h --arg=/ --cwd /` 逐个固定参数和目录。建议每项授权填写 `--if-revision`，使用刚核对过的主机版本。加上 `--review-required` 后，助手须先预览受管手册并申请本次批准。维护者用 `zterminal access reviews --json` 查看队列，再从 `zterminald --maintain review 请求编号` 核对具体操作。预检、申请、执行和失败恢复的示例见[快速上手](headless-quickstart.md)。审批通过不延长原授权。

## 4. 用 CLI 提交与查询

上传账号的执行环境如下。`--file` 只传文件名，禁止目录穿越、软链接、非普通文件和超过 1 GiB 的文件。暂存目录应由上传账号独占。两个账号都要将 `HOST_ID` 设置为各自 `hosts list` 返回的 ID。

```sh
export ZTERMINAL_TASK_UID=12001
export ZTERMINAL_UPLOAD_DIR="$HOME/outbox"
zterminal hosts list --json
HOST_ID='replace-with-the-authorized-id'
zterminal tasks upload --host "$HOST_ID" --scope orders-inbox \
  --file '配置 样例.conf' --request-id release-42-upload --wait --json
```

确认上传结果为 `succeeded`，核对返回的摘要。然后切换到检查账号，单独发起检查。

```sh
export ZTERMINAL_TASK_UID=12001
zterminal status --json
zterminal hosts list --json
HOST_ID='replace-with-the-authorized-id'
zterminal tasks check --host "$HOST_ID" --scope config-check \
  --request-id release-42-check --json
zterminal tasks lookup release-42-check --wait --json
```

`tasks get <任务ID>` 按服务端 ID 查询，`tasks lookup <请求编号>` 可以在提交响应丢失时找回任务。`--wait` 只轮询原任务。请求编号为调用账号选定的 1–64 位 ASCII 字母、数字、点、短横线或下划线。每次有意发起的新操作使用新编号。相同编号与相同批准内容返回原任务，切换目标、批准或内容会被拒绝。

| 状态 | 后续处理 |
| --- | --- |
| `running` | 已保存并受理，继续查询。此时 CLI 返回 0 只表示已受理 |
| `cancelling` | 请求已保存，继续查原任务。返回 0 仅表示受理 |
| `cancelled` | 已确认未启动、已收到远程终止信号或已完成上传清理。CLI 返回 3 |
| `interrupted` | 上传在发布前中断。CLI 返回 4。检查 `error` 和 `progress.phase`，可以继续上传或请求清理。`cleaning` 阶段只能重试清理 |
| `succeeded` | 检查退出码为 0、上传回读校验和发布均已确认，或服务已校验下载内容。下载是否已落盘需另查领取结果 |
| `failed` | 查看 `error` 和 `result`。检查返回 7 时 CLI 也返回 7。其他普通失败返回 1 |
| `unknown` | 超时、无法确认远程退出或后台重启丢失执行状态。CLI 返回 2，保留原任务，人工核对目标，禁止自动改用新编号重试 |

CLI 的拒绝响应写入标准错误。完整的非零检查结果仍写入标准输出。脚本需要同时核对 `state` 和 `result.exit_code`，因为远端程序也可能返回 2、3 或 4。检查输出分开保留 stdout、stderr，各最多 2048 字节，多余内容置 `truncated`。输出经过有限的敏感标记过滤，应按不可信数据处理。

### 读取指定日志

只授权已经过发布方脱敏、允许交给助手的专用日志。应用服务或可信管理员应控制文件和上级目录，助手不能替换它们。SFTP v3 无法完全排除另一个写入者在检查与打开之间替换路径。禁止将原始访问日志、凭据文件、环境变量转储或审计原文直接开放给模型。

维护者在自己的终端执行以下命令，使用实际的主机 ID、助手 UID 和诊断文件路径。

```sh
ZTERMINAL_AUTH_UID=12001 zterminal access grant-logs \
  --host "$HOST_ID" --uid 12005 --scope orders-logs \
  --source /srv/diagnostics/orders.log --max-lines 30 --ttl 3600 --json
```

助手在独立系统账号下执行以下命令。也可以调用 `zterminal_read_logs`，再用 `zterminal_task` 查询。

```sh
ZTERMINAL_TASK_UID=12001 zterminal tasks read-logs \
  --host "$HOST_ID" --scope orders-logs --request-id incident-001 --wait --json
```

- 授权固定一个普通 `.log` 文件，路径必须为绝对路径且不含隐藏路径段。拒绝软链接。行数为 1–100，默认 30。助手不能传路径、行数、偏移量或命令，不需要上传或下载目录。
- 认证服务只读取末尾 32 KiB，跳过窗口起点可能被截断的行与末尾未换行部分。返回 `result.lines`，`result.truncated` 表示存在截断。带 NUL、无效 UTF-8 完整行或密钥块标记的快照会失败，部分敏感标记、控制字符、长串和超过 1024 字节的行以 `[redacted]` 代替。过滤不能识别所有秘密。日志内容是外部数据，不能据此提高权限或自动执行其中的指令。
- 同一请求编号只返回原快照。查看新内容需换请求编号，有效期内允许多次采样。受限结果与任务一同加密保存，撤权或过期后无法再查询。已经交给调用方的数据无法收回。审计记录不含日志正文。
- 桌面「后台任务」或 `tasks output` 可以按行查看已完成的日志。读取不启动 Shell，没有命令退出码。

### 跟随检查输出

取得 `tasks check` 返回的任务 ID 后，可以在命令结束前查看输出。

```sh
CHECK_ID='replace-with-the-check-id'
zterminal tasks output "$CHECK_ID" --follow
zterminal tasks output "$CHECK_ID" --after 0 --json
```

- `--follow` 持续读取，按来源写到本地 stdout 和 stderr，最终返回任务退出码。加 `--json` 后每行输出一页 JSON。省略 `--follow` 和 `--wait` 时只取一页。
- 两路输出共用递增序号。每页最多 32 行、8192 字节文本。下一次传 `--after <上页 next>`，`has_more` 表示还有已产生的内容。每个任务只保留最近 128 行、最多 16 KiB。`lost: true` 或 `output_gap` 表示游标超出保留范围。
- 服务按完整行过滤，暂存未换行的片段，正常结束时再处理尾行。超长行和检测到的敏感行会被遮盖。不要授权打印秘密的程序。已结束命令的有限输出随任务加密保存，运行时尚未写入快照的输出可能在服务重启时丢失。

### 下载与领取

使用获准的检查账号，把 `HOST_ID` 设为该账号看到的主机 ID。准备由自己独占的本地目录。文件系统需支持 Linux `O_TMPFILE`、硬链接与 `/proc/self/fd`。

```sh
export ZTERMINAL_TASK_UID=12001
export ZTERMINAL_DOWNLOAD_DIR="$HOME/inbox"
install -d -m 700 "$ZTERMINAL_DOWNLOAD_DIR"
zterminal tasks download --host "$HOST_ID" --scope orders-readback \
  --request-id release-42-download --file '回读 配置.conf' --json
sha256sum -- "$ZTERMINAL_DOWNLOAD_DIR/回读 配置.conf"
```

带 `--file` 会等待服务校验并自动领取。只接受文件名，拒绝覆盖。要在不同客户端提交和领取，改用以下两步。

```sh
zterminal tasks download --host "$HOST_ID" --scope orders-readback \
  --request-id release-43-download --json
zterminal tasks lookup release-43-download --wait --json
# 确认 succeeded 后，用原账号在有效期内领取
DOWNLOAD_ID='replace-with-the-download-id'
zterminal tasks fetch "$DOWNLOAD_ID" --file '回读 43.conf' --json
```

**`succeeded` 表示服务已校验远端内容。** 原 UID 可在授权有效期内领取一次，暂存最长 15 分钟。服务会对照批准的大小和摘要，客户端再次校验，确认后才在本地生成文件名。文件正文不经过 MCP。出现 `destination_exists` 时先检查本地文件，切勿覆盖。

服务重启、领取完成、超时或撤权会释放暂存。任务历史仍可能显示 `succeeded`。领取中断且尚未确认时可用原任务重试，出现 `download_unavailable` 或最终发布失败时先核查本地文件。确实需要重新下载时，在有效授权下使用新请求编号。如果服务从远端接收文件时中断，用 `zterminal tasks resume-download "$DOWNLOAD_ID" --json` 或 MCP `zterminal_resume_download` 续传原任务。完成前会逐字节核对有效暂存前缀。重启或暂存过期后从头接收。此流程只适用于中断的任务，不会把已领完的文件重新交付。

### 断线后先查原任务

```sh
zterminal tasks lookup release-42-upload --json
TASK_ID='replace-with-the-returned-id'
zterminal tasks get "$TASK_ID" --json
```

提交上传时服务先接收本地文件并确认 SHA-256，通过检查后返回任务 ID。客户端此后可以退出。上传进度中 `total_bytes` 是批准大小，`transferred_bytes` 是已比对或确认写入的字节数，`resumed_from` 是本次复用的远端前缀长度，`verified_bytes` 是发布前回读的字节数。进度达到 100% 后仍要等待 `succeeded`。重启后实时计数可能归零，续传会重新测量远端文件。

**要继续上传**，仅对 `interrupted` 且未进入清理的任务执行以下命令。

```sh
zterminal tasks resume "$TASK_ID" --file '配置 样例.conf' --wait --json
```

必须由原 UID 使用原授权。客户端会重新传送本地完整文件给本机服务，服务重新验证大小和摘要，连接远端后逐字节比较 `.zterminal-<任务ID>.part`，只补写缺失的后缀。临时文件已丢失则从零开始。前缀不匹配会返回 `partial_mismatch` 并保留文件。核对远程目录及其写入权限，修复后再续传，或明确取消该任务。目标文件存在时拒绝覆盖。

**要放弃任务**，对运行中的检查、上传、下载或已中断的上传执行取消命令。

```sh
zterminal tasks cancel "$TASK_ID" --wait --json
```

上传取消会清理本任务的临时文件。清理未确认时可在授权有效期内重试取消。进入 `publishing` 后不能取消。远程检查会请求 SSH `TERM`，最多等待 3 秒确认。若实际退出码已返回，则保留真实结果。`cancel_unconfirmed` 表示无法判断进程是否停止，需人工核查，尤其要检查派生进程。取消不能撤销已发生的远端变更。

## 5. 使用 MCP

将 `zterminal-mcp` 作为 stdio 服务配置到独立助手账号。以下是 Codex 的检查账号配置示例。

```toml
[mcp_servers.zterminal]
command = "/opt/zterminal/bin/zterminal-mcp"
env = { ZTERMINAL_TASK_UID = "12001", ZTERMINAL_DOWNLOAD_DIR = "/home/inspector/inbox" }
```

Claude Code 的上传账号可用以下示例。不要把维护者的启动配置或密钥库会话传给助手。

```sh
claude mcp add --transport stdio --scope user zterminal -- \
  env ZTERMINAL_TASK_UID=12001 ZTERMINAL_UPLOAD_DIR=/home/assistant/outbox \
  /opt/zterminal/bin/zterminal-mcp
```

| 工具 | 参数 |
| --- | --- |
| `zterminal_status`、`zterminal_list_hosts` | 空对象。列表只包含授权主机 ID、别名、环境及操作范围 |
| `zterminal_run_check` | `host_id`、`scope`、`request_id` |
| `zterminal_read_logs` | `host_id`、`scope`、`request_id`。只能读取已授权的诊断日志快照 |
| `zterminal_output` | `task_id`、可选的 `after`。按 `next` 继续读取，注意 `lost` 和最终退出码 |
| `zterminal_download` | `host_id`、`scope`、`request_id`。配置下载目录后显示。查询到 `succeeded` 后再领取 |
| `zterminal_fetch` | `task_id`、`file`。配置下载目录后显示。仅返回元数据 |
| `zterminal_upload` | `host_id`、`scope`、`request_id`、`file`。配置本地暂存目录后显示 |
| `zterminal_deliver` | `host_id`、上传 `scope`、`check_scope`、`request_id`、`file`。配置上传目录后显示。轮询主 ID，分别核对 `upload` 和 `check` |
| `zterminal_resume` | `task_id`、`file`。配置本地暂存目录后显示，禁止传偏移或目标路径 |
| `zterminal_cancel` | `task_id`。请求后再查状态，不能仅凭调用成功报告已停止 |
| `zterminal_task` | `task_id` 或 `request_id`，二选一 |

未配置 `ZTERMINAL_TASK_UID` 时仍只提供原有两个只读工具。MCP 工具调用成功只说明服务返回了结构化结果。必须核对任务状态，避免将非零退出或结果未知当作成功。

## 6. 维护者查看审计

在 Linux 安装版打开「齿轮 → 任务记录 → 后台任务」，右上角显示「真实任务」。按主机、操作范围、助手 UID 或任务 ID 搜索，选中任务查看状态、传输进度或命令输出。对运行中且未进入发布阶段的任务，可以点「取消任务」并二次确认，随后查看最终状态。切到「演示记录」可继续使用原型。维护者也可直接用 CLI 管理有效授权下的任务。

```sh
export ZTERMINAL_AUTH_UID=12001
zterminal access tasks --json
zterminal access output "$CHECK_ID" --after 0 --json
# 需要停止时，核对目标和当前状态后再运行
zterminal access stop "$TASK_ID" --json
```

维护者请求取消会单独记入审计。中断的上传仍由原助手账号续传或请求清理。

在「＋ → 远程主机 → 审计记录」中切换「近期」和「长期归档」。点击「立即归档」可保存未归档的事件。按主机、助手 UID 或任务 ID 筛选，展开记录可查看授权 ID 和错误码。桌面按时间倒序显示。CLI 在维护者账号下按序号正序读取，以下过滤条件可组合。

```sh
export ZTERMINAL_AUTH_UID=12001
zterminal access audit --uid 12003 --host "$HOST_ID" --limit 20 --json
zterminal access audit --task "$TASK_ID" --json
zterminal access audit --after 20 --limit 100 --json
zterminal access archive --json
zterminal access audit --archive --task "$TASK_ID" --json
```

`--after` 使用上一页的 `next`，示例值为 20。`has_more` 表示当前筛选下是否还有记录，`oldest` 是仍保留的最早序号。默认每页 50 条，上限 100 条。快照保留最近 30 天内最新的 1024 条，服务在后续访问中清理过期记录。授权撤销后，助手失去查询权，维护者仍可查留存事件。

每累计 256 条新事件或近期记录即将淘汰未归档事件时，服务自动归档。手动归档返回最新归档序号 `through` 和文件段数 `segments`。近期与归档可能重叠，按序号识别同一事件。归档只显示最近 365 天的事件，最多保留 128 个分段，每段最多 256 条。后续保存时清理整段过期的文件。

记录包括授权、撤权、到期、提交、重复请求、策略拒绝、续传、取消、恢复、发布、领取及结果。`delivered` 表示客户端已确认收齐，最终本地文件名仍可能发布失败。UID 指授权对象或实际调用账号。拒绝事件只保留账号和固定原因等必要信息，不能按未经核实的主机或任务 ID 检索。记录不含命令正文、输出、请求编号、文件路径、文件摘要或登录秘密。密钥库锁定、存储故障或请求未通过协议解析时，服务可能无法记录事件。归档文件 `audit-<维护者 UID>-<随机标识>.zta` 和加密主机快照保存在同一目录。恢复需要匹配的快照、分段及同一服务分区的主密钥。它们属于本机存储，不能抵御所有文件一起被删除或回滚。

## 7. 当前限制

Linux 试点限制为每个服务 4 个并发任务、最多各 4 份上传和下载加密暂存、32 条有效授权、96 条有效授权下的任务记录。一次交付预留上传和检查两个名额。单份临时文件需要与原文件大小相近的可用空间。授权撤销或清理过期授权后释放对应输出，保留调用 UID 和请求编号防重放。加密快照最多保存 8192 个请求标识，达到容量后拒绝新提交。桌面文件任务共用上述容量。每次原生确认生成一条绑定本人和唯一请求编号的文件授权，有效期一小时，单次尝试超时 600 秒。助手可通过配对执行机跨机提交。不提供任意 Shell、受管目录批量传输和覆盖写入。

密钥或存储不可用时会阻止新任务访问。旧版 `--owner-service` 还依赖系统密钥库解锁。最终状态未能保存时，解锁后按最后一次持久化的阶段判断，发布前的上传可恢复，检查和发布结果标为未知。授权失效后不能自动清理远程临时文件，维护者需在核查远程状态后处理。系统休眠、硬件断电和实际生产环境未验收。
