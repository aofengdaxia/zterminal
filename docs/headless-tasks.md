# Linux 无头任务试用指南

P0.2 可以从 CLI 或 MCP 发起已批准的固定检查和单文件 SFTP 上传，退出客户端后继续查询。桌面窗口和显示器都不必保持开启。系统需要保持唤醒，认证账号的 Secret Service、密钥库和服务进程需要持续可用。

## 1. 在隔离环境复测

从仓库根目录运行，需要 Linux、Rust 工具链和 Docker。脚本使用独立的内部网络，无外部端口和宿主机密钥挂载。Docker 构建阶段会安装发行版依赖。用例结束后清理两台容器和网络。

```sh
bash tests/openssh/run.sh
```

如本机有可信、与容器架构匹配的 Linux 原生可执行文件，可选用下列环境变量增加真实客户端验证。传入可执行文件的绝对路径，脚本会把它复制进一次性客户端容器。可以只指定其中一个。不要传入依赖宿主机 Node 模块的启动包装脚本。

```sh
ZTERMINAL_TEST_CODEX=/path/to/codex \
ZTERMINAL_TEST_CLAUDE=/path/to/claude \
bash tests/openssh/run.sh
```

扩展测试在 Xvfb 内锁定临时桌面，验证调用前后 i3lock 持有键盘。Codex app-server 通过本地 MCP 列主机、提交检查并查询结果，Claude Code 通过 `claude mcp list` 做连接检查。客户端只使用容器内的临时配置，无模型请求。

## 2. 准备主机和账号

按 [Linux 桌面 SSH 主机管理](../README.md#linux-桌面-ssh-主机管理)保存一台测试主机，核实后端主机公钥。用 `cargo build --locked` 构建 CLI、MCP 和后台，将二进制安装到助手不可写的可信目录。以下 UID 和路径是示例。

| 身份 | 示例 UID | 权限 |
| --- | --- | --- |
| 认证服务 | 12001 | 持有加密快照和独立的密钥库会话，运行 `zterminald --owner-service 12002` |
| 维护者 | 12002 | 桌面管理主机，使用 `zterminal access` 发放及撤销授权 |
| 上传助手 | 12003 | 读取自己的待传文件，提交已核准内容 |
| 检查助手 | 12005 | 根据批准的操作名运行服务器上的固定检查 |

所有进程在同一 Linux 网络命名空间运行。助手不能使用 root、sudo、Docker 管理权，不能控制服务或维护者的启动文件、原生桌面和会话总线。**同一个 UID 下的所有客户端共享权限**。要让 Codex 与 Claude Code 分权，需要分别运行在不同系统账号中。进程名和 MCP 客户端名不作为身份依据。

在远端为上传准备专用目录，确保上层目录及目标目录不会被其他进程替换。检查脚本由受信任的管理员安装，不能由上传账号修改。脚本只打印适合提供给助手的诊断结果。应在远端限制 SSH 账号、脚本和 SFTP 目录的实际权限。

## 3. 维护者显式授权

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
  --ttl 3600 --timeout 30 --json
```

- `--program` 只接受单个绝对可执行路径，无参数、重定向或管道。复杂操作写入由维护者审核的脚本。
- `--file` 是维护者已审核的本地副本，CLI 计算大小和 SHA-256，授权绑定该内容及远程绝对路径。需另行将同一份待传文件放入上传账号的暂存目录。正文不写入授权记录或 MCP 消息。
- `--ttl` 以秒计，范围 1–86400。`--timeout` 以秒计，范围 1–300。授权在有效期内允许多次提交，限同一系统账号、主机及操作范围。上传禁止覆盖。要替换现有批准，先撤销原授权。
- 保存返回的 `grant.id`。`zterminal access revoke <授权ID> --json` 撤销单条授权。编辑并重新验证主机、轮换凭据或删除主机会撤销该主机全部授权。撤权中断本地连接，不能保证远程已启动的程序已经停止。

## 4. 用 CLI 提交与查询

上传账号的执行环境如下。`--file` 只传文件名，禁止目录穿越、软链接、非普通文件和超过 1 MiB 的文件。暂存目录应由上传账号独占。两个账号都要将 `HOST_ID` 设置为各自 `hosts list` 返回的 ID。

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
| `succeeded` | 检查退出码为 0，或文件读回摘要匹配且发布已确认 |
| `failed` | 查看 `error` 和 `result`。检查返回 7 时 CLI 也返回 7。其他普通失败返回 1 |
| `unknown` | 超时、无法确认远程退出或后台重启丢失执行状态。CLI 返回 2，保留原任务，人工核对目标，禁止自动改用新编号重试 |

CLI 的拒绝响应写入标准错误。完整的非零检查结果仍写入标准输出。脚本需要同时核对 `state` 和 `result.exit_code`。检查输出分开保留 stdout、stderr，各最多 2048 字节，多余内容置 `truncated`。输出经过有限的敏感标记过滤，应按不可信数据处理。

## 5. 使用 MCP

将 `zterminal-mcp` 作为 stdio 服务配置到独立助手账号。以下是 Codex 的检查账号配置示例。

```toml
[mcp_servers.zterminal]
command = "/opt/zterminal/bin/zterminal-mcp"
env = { ZTERMINAL_TASK_UID = "12001" }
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
| `zterminal_upload` | `host_id`、`scope`、`request_id`、`file`。配置本地暂存目录后显示 |
| `zterminal_task` | `task_id` 或 `request_id`，二选一 |

未配置 `ZTERMINAL_TASK_UID` 时仍只提供原有两个只读工具。MCP 工具调用成功只说明服务返回了结构化结果。必须核对任务状态，避免将非零退出或结果未知当作成功。

## 6. 当前限制

Linux 试点限制为每个服务 4 个并发任务、32 条有效授权、96 条有效授权下的任务记录。授权撤销或清理过期授权后释放对应输出，保留调用 UID 和请求编号防重放。当前加密快照最多保存 8192 个请求标识，达到容量后拒绝新提交。尚无通用任务归档、跨机提交、任意 Shell、覆盖上传、续传或大文件流式传输。

系统密钥库锁定会阻止新任务访问，任务进行中若无法保存最终结果，恢复后按未知处理。客户端断线不会取消已受理任务。超时或断线时可能留下 `.zterminal-<任务ID>.part`，先核查远程状态再人工清理。系统休眠、硬件断电和实际生产环境未验收。
