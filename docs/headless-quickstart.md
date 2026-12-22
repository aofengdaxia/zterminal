# 从空环境到第一次受管任务

**只想在本机用 Codex 或 Claude Code 连接已经保存的主机？** 打开桌面版「设置 → MCP 接入」，按[个人接入指南](build37.md)登记 IDE 一次。以后添加个人主机并确认 SSH 指纹即可使用。无需另装 CLI 或继续下面的独立账号步骤。

以下步骤适用于 Linux x86_64 与 Windows x64 执行机。可以只用后台程序、维护者自己的终端和 CLI。配置好以后，助手通过 MCP 或 CLI 工作，桌面客户端可以关闭，机器要保持唤醒。把笔记本合盖后若系统进入睡眠，请把执行机放到常在线主机。

## 先选路径

| 使用方式 | 需要什么 |
| --- | --- |
| 自己在桌面连接服务器 | 用「个人主机」。无需运行服务，无需给助手授权 |
| 本机不同账号下的助手 | 启动一次 `zterminald --headless`，维护者录入受管主机并授权，助手用任务通道 |
| 助手需要另一台机器上的执行机 | 在常在线 Linux 或 Windows 执行机上完成服务配置。用[单执行机配对](paired-executor.md)连接，向执行机的 SSH 接收账号授权 |
| 只检查工具和版本 | 单独运行无参数的 `zterminald`，使用 `zterminal status --json`。该入口不会获得远程主机权限 |

请使用同一 Build 的全套程序。Windows 的命令行文件为 `zterminal.exe`，桌面为 `zterminal-desktop.exe`。下面的示例假设完整的 `bin` 或安装目录已在当前账号的 PATH 中。如果直接在 PowerShell 打开解压目录，运行 `.\zterminal.exe`、`.\zterminald.exe` 等程序。程序所在目录应由对应账号或管理员控制，服务账号不能从助手能改写的目录启动程序。

## 1. 准备三个普通系统账号

| 账号 | 作用 | Linux 示例 |
| --- | --- | --- |
| 服务 | 独占 SSH 凭据、授权、任务、审计与加密文件。保留独立的用户目录 | UID 12001 |
| 维护者 | 本人信任的账号，核对指纹、录入凭据、批准任务和撤权 | UID 12002 |
| 助手 | 在此账号下运行 Codex、Claude Code、IDE 或受限的跨机接收端 | UID 12003 |

各账号有自己的主目录和文件权限。请勿让助手拥有维护者或服务账号的管理员权限。Linux 用 `id -u`，Windows 用 `whoami /user` 核对各自的实际身份。**下文所有账号编号均为示例**。服务身份须由管理员提供，不应从助手发来的文字直接采信。Windows 需要普通用户 SID，不能用用户名、组名或同一账号的另一个终端代替。

Linux 示例，使用**服务账号**在前台运行。保持进程运行，停止时按 Ctrl+C。参数为维护者 UID。

```sh
zterminald --headless 12002
```

Windows 示例，同样使用**服务账号**。PowerShell 会提示分别输入另外两个账号的 SID。

```powershell
$OwnerSid = Read-Host '维护者 SID'
$AssistantSid = Read-Host '助手 SID'
zterminald.exe --headless $OwnerSid --assistant-sid $AssistantSid
```

新模式不依赖桌面、D-Bus 或系统钥匙串。密钥和密文保存在服务账号的 `.zterminal-headless` 私有目录内。Linux 按维护者 UID 分区，Windows 按三个身份组合分区。更换 Windows 助手身份后，服务不会把另一身份组合的旧授权交给新账号。密钥丢失时保留整个目录，先恢复可信备份。能读取完整目录的人也可能解密数据。

Linux 旧用户的 `--owner-service` 仍按旧配置使用 Secret Service。新旧模式的主机与授权独立，没有静默迁移或降级。一个服务账号同时只运行一个实例。无头后台为前台进程，锁屏不会退出，关机、休眠、注销或关闭启动它的终端可能停止服务。安装包不会修改系统的开机启动设置。

## 2. 在维护者账号录入主机

**桌面方式**　打开「设置 → 本机自检 → 绑定本机认证服务」。在本机系统窗口中输入服务 UID，Windows 输入服务 SID 和助手 SID。连通后记住绑定。选「＋ → 远程主机 → 受管主机」添加主机。若启动器已经设置认证账号，桌面尊重启动器，无法验证时不会改连已保存的其他账号。解除绑定只删除本机的身份设置，不会撤权或删除服务上的主机。

**无桌面方式**　用维护者账号打开本人控制、不共享也不录制的交互终端。界面保存的绑定只供桌面使用。设置本次维护所用的服务身份。

```sh
# Linux，填写服务 UID
export ZTERMINAL_AUTH_UID=12001
```

```powershell
# Windows，填写启动服务时使用的身份
$env:ZTERMINAL_AUTH_SID = Read-Host '服务 SID'
$env:ZTERMINAL_ASSISTANT_SID = Read-Host '助手 SID'
```

运行本机维护控制台。示例域名 `lab.example.invalid` 不可用，请替换为已获准使用的测试主机。

```text
zterminald --maintain host add --alias lab --address lab.example.invalid --port 22 --login operator --environment test --method password --json
zterminal access list --json
```

把控制台显示的 SHA-256 指纹与服务器管理后台或管理员独立提供的指纹核对。确认一致才输入 `yes`。密码只在关闭回显的控制台提示中输入。使用 `--method ed25519` 时，按提示提供维护者私有的未加密 OpenSSH Ed25519 私钥的绝对路径。不要把密码、私钥、私钥路径放到命令、环境变量、脚本、模型或 MCP 配置中。重定向输入不能代替凭据录入。

保存后记下列表里主机的 `id` 和 `revision`。测试、轮换和移除都可使用控制台。后两项会先显示受影响的授权，需要重新确认。轮换完成后使用原主机 ID 和新版本逐项重新授权。

```text
zterminald --maintain host test HOST_ID --json
zterminald --maintain host rotate HOST_ID --if-revision REVISION --json
zterminald --maintain host remove HOST_ID --if-revision REVISION --json
```

## 3. 仅批准一种检查

在维护者终端用 `zterminal access list --json` 查到的值替换 `HOST_ID` 与 `REVISION`。下列授权允许助手在一小时内查询 Linux 服务器的磁盘空间。先确认远端拥有该程序。Windows 执行机连接的目标仍是提供 POSIX Shell 和 SFTP 的服务器。

```sh
zterminal access grant-check --host HOST_ID --if-revision REVISION \
  --uid 12003 --scope disk --program /usr/bin/df --cwd / \
  --arg=-h --arg=/ --ttl 3600 --timeout 30 --json
```

```powershell
zterminal.exe access grant-check --host HOST_ID --if-revision REVISION --assistant-sid $env:ZTERMINAL_ASSISTANT_SID --scope disk --program /usr/bin/df --cwd / --arg=-h --arg=/ --ttl 3600 --timeout 30 --json
```

也可在桌面「设置 → 受管主机授权」选择受管主机。程序、参数列表与工作目录都由维护者固定。每个参数单独填写，最多 16 个、合计 1024 字节，不能包含秘密或 Shell 操作符。命令运行在已授权目标的独立 SSH 通道。允许任意脚本解释器、执行可被助手改写的文件或选择不可信工作目录都会扩大权限。应选由维护者控制的固定程序和目录。

## 4. 在助手账号自检和试跑

Linux 在**助手账号**运行以下命令。只填写服务 UID。Windows 桌面用户可改用下方 PowerShell 示例。

```sh
export ZTERMINAL_TASK_UID=12001
zterminal doctor --json
zterminal tasks check --host HOST_ID --scope disk --request-id disk-001 --wait --json
```

```powershell
$env:ZTERMINAL_TASK_SID = Read-Host '服务 SID'
zterminal.exe doctor --json
zterminal.exe tasks check --host HOST_ID --scope disk --request-id disk-001 --wait --json
```

`doctor` 和 MCP 的 `zterminal_inspect` 只读取授权清单、作用域、到期时间、超时及文件通道状态，不登录目标机。`ready=false` 表示没有同时具备有效授权和必要通道的动作，或仅连接了公开状态服务，CLI 此时返回 5。`ready=true` 仍要通过实际获批的检查确认目标在线。检查完成要核对 `state` 与 `result.exit_code`。断线后用 `zterminal tasks lookup disk-001 --json` 取回原结果，新操作使用新编号。

**接入 IDE**　用运行 IDE 的独立账号打开「设置 → MCP 接入 → 高级接入 → 本机受管」，填服务 UID 或 SID，点「检查可用权限」。按需启用文件工具，选择检测到的客户端并注册，重启客户端。只添加了「本机服务」时只提供基础发现能力。无桌面时把下面的示例合并进自己的 MCP 配置，保留其他服务器。Windows 手动配置请换成该账号可信的绝对路径，环境字段换成 `ZTERMINAL_TASK_SID` 与实际服务 SID。不要把 `ZTERMINAL_AUTH_*` 交给助手。

```json
{
  "mcpServers": {
    "zterminal": {
      "command": "/usr/bin/zterminal-mcp",
      "args": [],
      "env": { "ZTERMINAL_TASK_UID": "12001" }
    }
  }
}
```

```toml
[mcp_servers.zterminal]
command = "/usr/bin/zterminal-mcp"
[mcp_servers.zterminal.env]
ZTERMINAL_TASK_UID = "12001"
```

`readiness` 按 `run_check`、`read_logs`、`upload`、`download` 汇总所有主机上的 `active_scopes` 和 `approval_scopes`。`blocked_reason` 为 `no_active_grant` 时先检查授权与有效期，为 `file_channel_disabled` 时检查助手账号文件目录和启用的文件方向。操作可用仍可能需要逐次审批。请再核对 `hosts` 中的目标与范围。`target_checked=false` 表示未访问目标机。

## 5. 用手册复用步骤和逐次审批

在桌面「设置 → MCP 接入 → 高级接入」自检成功后，可以在空白手册中使用「从个人手册整理」，逐项指定当前目标已批准的操作。只有明确匹配的步骤会进入预览。原始命令、历史路径与人工核验说明仅供本机参考。新草稿需要重新填写待发文件名。

维护者可在创建授权时加 `--review-required`，或在「执行方式」选择「逐次审批」。这类权限不能从单步命令、普通交付或续传接口绕过审批。在「MCP 接入 → 检查可用权限」中选主机、添加步骤、调整顺序，复制 MCP 参数或 CLI 手册。也可以手写下列 `manual.json`，替换主机 ID。

```json
{
  "host_id": "HOST_ID",
  "run_id": "disk-check-001",
  "version": 1,
  "steps": [
    { "action": "run_check", "scope": "disk" }
  ]
}
```

| 谁来做 | Linux 维护与操作命令 | MCP 对应操作 |
| --- | --- | --- |
| 助手只读预览 | `zterminal runbook preview --json < manual.json` | `zterminal_runbook`，`mode=preview`，将同一个 JSON 对象传给 `manual` |
| 如需审批，助手提交请求 | `zterminal runbook request --plan-id PLAN_ID --json < manual.json` | `mode=request`，附 `manual` 和预览返回的 `plan_id` |
| 维护者核对、决定 | `zterminal access reviews --json`，再在独立控制台执行 `zterminald --maintain review REVIEW_ID --json` | 助手没有授权工具。维护者还可用「受管主机授权」查看原生核对窗口 |
| 助手重新预览后执行 | `zterminal runbook run --plan-id PLAN_ID --wait-seconds 60 --json < manual.json` | `mode=run`，提交原 `manual` 与 `plan_id` |
| 断线恢复 | 用原 JSON 重新预览，核对步骤、回执和 `next` | 用原 `run_id` 和相同参数重新预览 |

Windows PowerShell 传入 JSON 使用 `Get-Content -Raw -Encoding UTF8 .\manual.json | zterminal.exe runbook preview --json`。含中文文件名时请使用 UTF-8 的 PowerShell 7，或在 Windows PowerShell 中先将 `$OutputEncoding` 设为 `[System.Text.UTF8Encoding]::new($false)`。

- 每次运行只针对一台主机，1 到 32 步。可用动作是 `run_check`、`read_logs`、`upload`、`download`。只引用已批准的 `scope`。上传另填 `file`，只允许本地待发目录中的基本文件名。这个名称不会发给执行机。后台独立核对批准的文件大小、摘要及目标。
- 计划绑定原调用者、主机、版本、执行顺序、授权和前置检查模式。调整这些信息或重新授权后，旧计划不能继续。审批最多有效 15 分钟，也受最早授权到期时间约束。审批本身不执行任务。远程维护者可从本人可信终端登录执行机，用维护者账号核对原始请求。代理只接受任务协议。
- 选填的顶层字段 `"preflight": true` 要求至少两步，首步为维护者专为这个约定准备的检查程序。退出 0 继续，退出 42 表示目标已满足，手册状态为 `already_satisfied`，后续步骤标记 `skipped`。首步的真实退出码及非零记录仍可核对。其他非零码、未知结果、取消、中断都会停止。普通手册的退出 42 仍是失败。
- 执行按步推进，运行客户端退出后已提交的任务继续，后续步骤不会自行提交。`run` 返回 6 表示仍有工作或等待时间已到。检查原回执后再继续。不会回滚已经发生的变更，不会自动重放结果未知的写操作。

## 6. 文件与撤权

MCP 设置选择上传、下载或双向。手动维护 MCP 环境可设置 `ZTERMINAL_MCP_FILES` 为 `upload`、`download` 或 `both`，程序创建该助手专用的 `zt-out` 和 `zt-in` 目录。CLI 单独用 `ZTERMINAL_UPLOAD_DIR` 和 `ZTERMINAL_DOWNLOAD_DIR` 指定私有目录。不要同时使用两套目录配置。上传、检查、日志和下载分别授权，收发目录不代表可读写整个远端目录。

下载需要可信的大小和 SHA-256。下载中断后显式运行 `zterminal tasks resume-download TASK_ID --json` 或 MCP `zterminal_resume_download`。同一服务进程在保留期内可核对加密暂存数据的整个前缀后继续。重启或分片过期后，没有可信前缀时从头重新下载。摘要不符、前缀变化、越权或重名时不会发布。核验完成后，用 `zterminal tasks fetch TASK_ID --file 结果.txt --json` 或 MCP `zterminal_fetch` 领取一次。大文件建议让助手先查原任务进度，避免重复提交。

维护者通过 `zterminal access tasks --json` 查进度，`zterminal access stop TASK_ID --json` 请求停止，`zterminal access audit --json` 看脱敏记录。要撤销一项权限，用 `zterminal access list --json` 核对授权 ID，再执行 `zterminal access revoke GRANT_ID --json`。撤权不保证远端已经发生的副作用可以撤回。更多例子见[文件、日志与审计](headless-tasks.md)。
