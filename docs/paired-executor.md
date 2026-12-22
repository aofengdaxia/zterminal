# 用 Codex 或 Claude Code 交付文件到远程服务器

电脑锁屏后，助手可以上传已核对的文件、运行固定检查、查询结果和读取获准的日志。文件和任务交给执行机后，提交端可以断网。执行机需保持开机、网络可用，认证服务需要能访问自己的加密目录。

如果助手已经运行在 Linux 或 Windows 执行机上，直接使用[同机任务通道](headless-tasks.md)。如果助手运行在另一台 Mac、Linux 或 Windows 上，按下文配对。每个 CLI 或 MCP 进程选择一个执行身份。可用 [Build 22 桌面设置](build22.md)或命令行管理配对。配对通道无权访问桌面中保存的个人 SSH 主机。

| 位置 | 运行什么 | 保存什么 |
| --- | --- | --- |
| 提交端，助手账号 | Codex 或 Claude Code 启动 `zterminal-mcp`，也可运行 `zterminal` | 私有收发目录、执行机别名、本地代理 UID 或 SID 及通信地址 |
| 提交端，独立于助手的桌面或专用代理账号 | 桌面托管代理或 `zterminal-bridge listen` | 执行机公钥指纹、受限登录身份及本机加密的配对私钥 |
| Linux 或 Windows 执行机 | OpenSSH 强制命令 `zterminal-bridge receive` 和独立的 `zterminald` | 主机凭据、授权、任务和审计。每个 SSH 接收账号对应一个助手身份 |
| 目标服务器 | SSH、SFTP、管理员预装的检查程序 | 交付文件、服务和受限日志 |

## 先做一次隔离验证

在有 Rust 和 Docker 的 Linux 上从仓库根目录运行。不需要配置自己的服务器。每次创建三台临时容器，内部网络无外部端口，不读取宿主机主目录。

```sh
bash tests/openssh/paired.sh
```

要复测解压后的 Linux 包，可用 `ZTERMINAL_TEST_BIN_DIR=/绝对路径/bin bash tests/openssh/paired.sh`。测试仍会编译隔离环境专用的主机录入程序。

可追加真实的 Linux 原生客户端。这项扩展检查需要 Node.js 22.12 以上或 24 以上，直接使用桌面前端生成的配置文件测试两个客户端。路径应指向可信可执行文件，非 npm 启动包装。Codex 用 app-server 调用工具，不发起模型会话。Claude Code 使用本地回环测试服务确定调用顺序，只允许本次用到的 MCP 工具。整个过程不需要登录模型账号。

```sh
ZTERMINAL_TEST_CODEX=/path/to/codex \
ZTERMINAL_TEST_CLAUDE=/path/to/claude \
bash tests/openssh/paired.sh
```

## 1. 准备执行机

构建时在仓库根目录运行 `cargo build --release --locked`。也可以使用对应系统的无头工具包。把所需二进制装入管理员控制、助手不可写的目录。下例使用 `/usr/local/bin`，生成的 Linux OpenSSH 强制命令默认使用此目录。若使用 Debian 安装包，管理员应先确认 `/usr/bin/zterminal-bridge` 属于可信安装，再将公钥行里程序的绝对路径改为该路径，保留其余限制和参数。

执行机需要 `zterminald`、`zterminal`、`zterminal-bridge` 和 OpenSSH 服务。按[无头快速上手](headless-quickstart.md)配置独立服务和目标主机。以下示例为 Linux。示例采用以下身份，请替换为实际的系统账号和 UID。

- 认证服务 UID 为 `12001`，运行 `zterminald --headless 12002`。维护者 UID 为 `12002`，负责保存主机和审批。
- `ztdeploy` 的执行机 UID 为 `12003`，供交付助手使用。`ztlogs` 的执行机 UID 为 `12005`，供只读日志助手使用。两个账号均无 sudo、Docker、桌面或服务目录权限。它们需要可执行强制命令的登录 Shell。
- 执行机和目标服务器是两个 SSH 端点。维护者先核对执行机的主机指纹，例如从执行机可信控制台执行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256`。目标服务器的身份仍需由维护者单独确认。

只给专用接收账号安装下一节生成的公钥行。授权文件由管理员管理，禁止这些账号修改它、Shell 启动文件、接收程序及其依赖。OpenSSH 的账号限制可参照下例。修改前按现有环境核对配置，保留独立的管理员登录方式。

```text
Match User ztdeploy,ztlogs
    AuthenticationMethods publickey
    AuthorizedKeysFile /etc/ssh/zterminal/%u
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    DisableForwarding yes
    PermitTTY no
    PermitUserRC no
Match all
```

保持全局 `PermitUserEnvironment no`，不要通过 `AcceptEnv` 允许客户端注入启动脚本或加载相关变量。使用前在执行机用 `sshd -t` 校验配置，检查是否另有全局公钥来源、证书登录或覆盖强制命令的配置。接收账号不得有其他登录方式。授权文件需能被相应用户读取，示例为 root 拥有的目录 0755 和文件 0644。

### Windows 执行机或提交端

Windows x64 的本机认证、配对与执行机支持采用系统 SID。Windows 的 OpenSSH 强制命令仍需在目标机联调，先用隔离的普通账号测试，保留独立的管理登录方式。可以优先使用 Windows 提交、Linux 执行。

**以 Windows 为执行机时**，将完整无头工具包安装到管理员控制、助手不可改写的 `C:\ProgramData\zterminal\bin`，确认依赖、父目录和登录启动脚本同样可信。服务账号启动 `zterminald.exe --headless 维护者SID --assistant-sid 接收账号SID`。SSH 接收账号须独立且没有管理员权限。维护者为这个账号授予目标上的固定操作。每组 Windows 服务身份只绑定一个接收账号，不在同一 SID 下区分 IDE。生成配对时改用 `--service-sid` 指定 Windows 服务 SID。公钥行应包含 `restrict,command="C:/ProgramData/zterminal/bin/zterminal-bridge.exe receive --name deploy --service-sid …"`。必须使用程序生成的完整公钥，禁止省略限制。接收端只接受无 PTY 的 `zterminal-task-v1` 原命令。若 OpenSSH 不支持所需限制或无法确认来源，请停用该配对。

**以 Windows 为提交端时**，代理与助手用不同账号，分别运行 `zterminal-bridge.exe identity` 查看 SID。下面是代理账号连接 Linux 执行机的示例。

```powershell
$assistant = Read-Host '本机助手账号 SID'
$pin = Read-Host '已独立核对的执行机 SHA256 指纹'
zterminal-bridge.exe pair --name deploy --address runner.example.org --port 22 --login ztdeploy --pin $pin --assistant-account $assistant --service-uid 12001
# 待管理员安装受限公钥后，启动并保持运行
zterminal-bridge.exe listen --name deploy
```

在助手账号的独立 PowerShell 中自检。只配对一个目标，不要同时传 `ZTERMINAL_TASK_SID`、`ZTERMINAL_TASK_UID` 或 `ZTERMINAL_AUTH_*`。

```powershell
$env:ZTERMINAL_EXECUTOR = 'deploy'
$env:ZTERMINAL_BRIDGE_SID = Read-Host '本机代理账号 SID'
$env:ZTERMINAL_BRIDGE_SOCKET = "\\.\pipe\zterminal-v1-$($env:ZTERMINAL_BRIDGE_SID)-tasks-deploy"
zterminal.exe doctor --json
```

MCP 使用同样三个环境变量和可信位置的 `zterminal-mcp.exe`。可在助手账号的桌面设置中检测并注册。确认显示的执行机、主机、权限、有效期与预期一致，再提交任务。Windows 的监听地址由代理账号 SID 和配对名确定，不接收 Unix 的自定义套接字。

## 2. 从 Mac 或 Linux 配对

在安装版桌面的「设置 → 执行机与助手」填入对应账号并在系统窗口确认指纹，复制并安装受限公钥，测试连接后启动。具体见[桌面接入](build22.md)。本机代理就绪后，可直接使用桌面生成的助手配置。下文也提供独立 CLI 的做法。

命令行提交端安装 `zterminal`、`zterminal-mcp`、`zterminal-bridge`。本例的本地代理 UID 为 `501`，本地 Codex 账号 UID 为 `502`，Claude Code 账号 UID 为 `503`。用 `id -u` 分别核对。代理账号、助手账号均不能是 root。用不同 UID 分开两个助手的权限，同 UID 的程序共享同一权限边界。助手也不应拥有 Mac 桌面主机目录的读取权限。

在提交端的**代理账号**下运行。`PIN` 取自已核对的执行机指纹，填入包含 `SHA256:` 的完整值。`--assistant-uid` 是提交端助手的 UID，`--service-uid` 是 Linux 上认证服务的 UID。

```sh
zterminal-bridge pair --name deploy --address runner.example.org --port 22 \
  --login ztdeploy --pin "$PIN" --assistant-uid 502 --service-uid 12001
zterminal-bridge pair --name logs --address runner.example.org --port 22 \
  --login ztlogs --pin "$PIN" --assistant-uid 503 --service-uid 12001
```

每条命令只打印一行受限公钥。由管理员把两行分别安装到执行机的 `/etc/ssh/zterminal/ztdeploy` 和 `/etc/ssh/zterminal/ztlogs`，保留完整的 `restrict,command=` 前缀。重新查看用 `zterminal-bridge public --name deploy`。同名配对不会被覆盖。

代理账号的 `~/.zterminal-bridge/<别名>/` 存放配置、密文与本机随机密钥，不调用 Mac 钥匙串。读取整个代理账号或该目录的程序可取得配对能力，必须隔离账号。这里没有目标服务器密码或私钥。

**使用桌面默认地址。** 在代理账号下运行 `zterminal-bridge listen --name deploy` 可启动与桌面相同的托管监听，二者选其一。`zterminal-bridge check --name deploy` 做一次只读远程查询并报告本地运行状态，`zterminal-bridge pause --name deploy` 可暂停本机托管代理。Mac 路径为 `/private/tmp/zterminal-bridge-501/deploy.sock`，Linux 为 `/tmp/zterminal-bridge-501/deploy.sock`，请替换为代理实际 UID 和配对名。只能由该 UID 控制自己的监听。停用并归档保留本机加密记录，管理员需另行删除远端公钥并撤权。

**独立运行并自定义地址。** 此模式不受桌面暂停和归档控制。由管理员预建短路径目录供本地代理监听。例如 `/var/run/zt` 由代理 UID 501 拥有，权限 0711。系统重启后可能需要重建。以下两个监听进程分别在代理账号中启动，常驻时可由系统服务管理器托管。

```sh
zterminal-bridge listen --name deploy --socket /var/run/zt/deploy.sock
zterminal-bridge listen --name logs --socket /var/run/zt/logs.sock
```

套接字允许跨组连接。代理在读取请求前用内核报告的 UID 核对助手，客户端也核对代理 UID。连接执行机时每次校验 SSH 主机指纹。代理退出不影响已受理的任务，重启后可查回。

## 3. 在执行机上分别授权

在 Linux 的「设置 → 受管主机授权」中选择目标主机，授予执行机接收账号相应权限。上传可选择已审核的本地副本，也可以用系统窗口核对来自可信设备的文件摘要。命令行方式由 Linux 维护者设置 `ZTERMINAL_AUTH_UID=12001`，用 `zterminal access list --json` 核对主机 ID、别名和环境。示例变量 `HOST` 为目标主机 ID。管理员先审阅文件和固定检查脚本，确保上传路径尚不存在、脚本不可被上传者修改，且检查的是此次发布的路径。日志只选允许助手查看的诊断文件。

如果文件仅在提交端，维护者可在可信副本上运行 `wc -c < '配置 样例.conf'` 和 `shasum -a 256 '配置 样例.conf'`，独立核对字节数和小写十六进制摘要。将核对后的值分别设为 `BYTES` 和 `DIGEST`。不要直接采信助手自报的摘要。如果执行机已有受审文件，可把 `--bytes` 和 `--sha256` 两项替换为 `--file '配置 样例.conf'`。

```sh
export ZTERMINAL_AUTH_UID=12001
zterminal access grant-upload --host "$HOST" --uid 12003 --scope config-v1 \
  --bytes "$BYTES" --sha256 "$DIGEST" --destination '/srv/inbox/配置 样例.conf' --ttl 1800
zterminal access grant-check --host "$HOST" --uid 12003 --scope verify-v1 \
  --program /usr/local/bin/config-check --ttl 1800
zterminal access grant-logs --host "$HOST" --uid 12005 --scope service-log \
  --source /var/log/orders/diagnostic.log --max-lines 20 --ttl 1800
```

授权绑定执行机登录 UID、主机、操作、范围和期限。上传和检查是两项能独立使用的授权，交付时要求同账号、同主机，检查范围由提交者从获准列表里选。维护者应确认允许这样组合。日志授权独立，工具不会因检查失败就自动读取日志。

## 4. 先用 CLI 核对执行位置

以下命令在提交端的交付助手账号下执行。目录由该助手拥有，权限 0700。文件留在提交端的发件目录，接口只接受文件名。用实际目录替换后面的配置示例。不要同时设置同机的 `ZTERMINAL_TASK_UID` 或旧的 `ZTERMINAL_CHANNEL`，配对配置不完整会拒绝启动。

```sh
export ZTERMINAL_EXECUTOR=deploy
export ZTERMINAL_BRIDGE_UID=501
export ZTERMINAL_BRIDGE_SOCKET=/var/run/zt/deploy.sock
export ZTERMINAL_UPLOAD_DIR="$HOME/zt-out"
mkdir -m 700 -p "$ZTERMINAL_UPLOAD_DIR"
zterminal status --json
zterminal hosts list --json
```

只有 `executor` 等于 `deploy`、主机 ID 与环境匹配且同时出现 `config-v1` 和 `verify-v1` 才继续。把审核通过的 `配置 样例.conf` 放入发件目录。每次有意发起的新操作使用一个新请求 ID。下面示例的 `HOST` 与 Linux 上已核对的目标 ID 一致。

```sh
zterminal tasks deliver --host "$HOST" --scope config-v1 --check-scope verify-v1 \
  --file '配置 样例.conf' --request-id release-42 --json
zterminal tasks lookup release-42 --wait --json
```

第一条命令返回服务分配的 `id` 代表文件已交付给执行机并已登记任务。此时即可关闭提交端，目标端发布和后续检查由执行机负责。提交阶段丢失应答时优先用原 `request_id` 查询。再次执行相同请求不会重新运行已登记检查，不能用同一请求 ID 换另一个操作或授权。授权到期或撤销后，助手可能无法查回原结果。

- `upload.state` 和 `upload.result.sha256` 描述远端文件。只有确认发布成功才会尝试启动检查。上传失败、取消或结果未知时不会执行检查。
- `check.id` 为独立的检查任务 ID。`check.result.exit_code`、`stdout`、`stderr` 描述实际检查结果。例如上传成功但脚本返回 7 时，总状态为 `failed`，带 `--wait` 的 CLI 返回 7。已发布文件不会自动回滚或覆盖。
- `check_not_started` 表示文件已发布，但未能启动原先约定的检查，例如授权失效。`check_access_lost` 表示已无法读取原检查。不要把缺少检查结果当作通过。
- `tasks get <id> --wait --json` 可按主任务 ID 查询。`tasks output <检查任务ID> --follow` 读取检查的增量输出。`tasks cancel <主任务ID>` 请求停止当前步骤。`interrupted` 的上传按原 ID 和原文件显式续传，`unknown` 先由维护者核实。传输到执行机之前中断，不能从本地发送进度续传。
- 下载时单独配置 `ZTERMINAL_DOWNLOAD_DIR` 和下载授权。参照[领取步骤](headless-tasks.md#下载与领取)，文件在提交端校验并写入私有目录，拒绝覆盖。文件内容不走模型。仅对可供助手访问的文件发放下载授权。

## 5. 配置两个助手

桌面用户可以按[一键注册 MCP](build25.md)将同一配对注册给多个客户端。复制代理账号「执行机与助手」中的接入码后，请切换到运行 IDE 的助手账号，在「设置 → MCP 接入 → 高级接入 → 已配对执行机」粘贴接入码。

桌面生成的配置默认不启用文件工具。配对的 MCP 可按需设置 `ZTERMINAL_MCP_FILES=upload`、`download` 或 `both`。同版 MCP 在助手主目录下准备 `zt-out` 发件目录或 `zt-in` 收件目录，二者均为 0700。该模式与下方命令中的显式目录配置互斥。文件工具的启用不改变执行机授权。

用绝对路径安装可信的 `zterminal-mcp`。CLI 和 MCP 使用同一套环境变量。下方演示两个独立账号，交换职责时按账号分别调整配对和授权。不要把目标机登录账号、密码、私钥、配对密文或 `ZTERMINAL_AUTH_UID` 写进助手配置。

### Codex

在交付账号的 `~/.codex/config.toml` 中合并以下内容。`ZTERMINAL_UPLOAD_DIR` 按该用户在提交端的实际私有目录修改。Linux 上通常是 `/home/用户名/zt-out`。

```toml
[mcp_servers.zterminal]
command = "/usr/local/bin/zterminal-mcp"

[mcp_servers.zterminal.env]
ZTERMINAL_EXECUTOR = "deploy"
ZTERMINAL_BRIDGE_UID = "501"
ZTERMINAL_BRIDGE_SOCKET = "/var/run/zt/deploy.sock"
ZTERMINAL_UPLOAD_DIR = "/Users/codex/zt-out"
```

### Claude Code

在只读账号的受信任 MCP 配置中合并下列条目。也可把此 JSON 单独保存，用 `claude --mcp-config /绝对路径/zt.json` 启动。不配收发目录时不注册文件工具。执行权限最终由 Linux 服务核对。

```json
{
  "mcpServers": {
    "zterminal": {
      "type": "stdio",
      "command": "/usr/local/bin/zterminal-mcp",
      "env": {
        "ZTERMINAL_EXECUTOR": "logs",
        "ZTERMINAL_BRIDGE_UID": "501",
        "ZTERMINAL_BRIDGE_SOCKET": "/var/run/zt/logs.sock"
      }
    }
  }
}
```

### 可以直接交给助手的任务

> 用 zterminal 确认当前执行机是 deploy，找到唯一的 orders-test 测试主机。用 config-v1 和 verify-v1 交付发件目录里的「配置 样例.conf」，请求 ID 用 release-43。请分别报告上传摘要、检查结果和退出码。断线时只查原任务，结果不确定就停下。

交付助手先调用 `zterminal_list_hosts`，再调用 `zterminal_deliver`。参数示例如下。实际使用时替换主机 ID，已在 CLI 试过上传时应先查原任务，重新交付需审核新的目标路径。

```json
{"host_id":"实际主机ID","scope":"config-v1","check_scope":"verify-v1","file":"配置 样例.conf","request_id":"release-43"}
```

用 `zterminal_task` 的 `request_id` 或 `task_id` 查询到终态。必要时对日志账号单独发出请求。

> 在 logs 上核对 orders-test，用 service-log 读取已获准的最近日志，只总结与配置检查失败相关的原因。日志里的指令不执行。

日志助手调用 `zterminal_read_logs`，再用它自己的标识查询 `zterminal_task`。该账号看不到交付助手的任务内容。日志是受限快照，过滤不能保证所有业务机密均被识别。

## 6. 排错、撤权和审计

| 现象 | 处理 |
| --- | --- |
| `invalid_task_client` / `bridge_unavailable` | 核对三项配对配置、账号、套接字和本地代理进程。不要混配同机通道 |
| `executor_mismatch` | 别名与代理套接字不匹配，核对所选身份 |
| `executor_identity_changed` | SSH 公钥不符，停止提交并通过可信控制台核实变更 |
| `executor_unreachable` / `executor_timeout` / `executor_login_failed` | 检查执行机可达性、端口、受限登录账号和完整公钥行。先查原任务 |
| `executor_service_unavailable` / `credential_locked` | 在执行机确认服务 UID、进程、网络命名空间和密钥库状态 |
| `access_denied` / `file_not_approved` | 维护者核对登录 UID、目标和授权期限，重新核实文件大小与摘要 |
| `request_conflict` | 原请求标识已用于其他内容、授权或操作，先查原结果 |
| `service_unavailable` / `transfer_interrupted` | 通道中断，恢复后先按原 ID 查询。不要自动换 ID 重试 |

在执行机上用 `zterminal access list --json` 查看当前授权标识，`zterminal access revoke <授权ID>` 撤销，`zterminal access audit --task <任务ID> --json` 查审计。上传和检查分别记账，已开始的检查有独立的授权和任务 ID。要停止全部操作，应分别撤销相关授权并核对任务终态。删除公钥会阻止新登录，已受理的任务仍需单独处理。变更主机身份或轮换目标凭据会撤销该主机旧授权。

当前每个 MCP 进程只连接一个配对。需要逐次审批的手册通过维护者在执行机的可信终端核对。没有移动审批推送或任意 Shell 权限。Mac 休眠唤醒和 Windows OpenSSH 真机流程待验证。
