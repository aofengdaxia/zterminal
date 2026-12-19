# Build 21 操作与复测

本次对应 [Build 19 复盘](product-review-build19.md#体验复测发现) 的第 4 至 7 项和第一阶段的版本基线。第 1 至 3 项和新建标签快捷键已在 Build 20 修复，本轮继续回归。

## 推荐试用顺序

### 1. 找回命令，查终端输出

1. Mac 本地 zsh 先执行 `df -h /`。按 ⌘ F 搜索输出中的 `Mounted`，用回车、Shift 回车切换，Esc 返回。Linux 和 Windows 使用 Ctrl Shift F。每个窗格只搜索自己的滚动内容。
2. 打开右上角时钟，选择「启用本次历史」并确认。再执行 `df -h /`，在「本次会话」查找。点击回填后检查光标，按回车前不应产生第二次输出。
3. 从同一主机另开标签，在「这台主机」查找并清空。Mac 普通 SSH 可另开 Bash 历史标签，保留原会话。远端要求 Bash 4.4 以上及可识别的单行提示符。无法识别边界的命令、隐藏输入和未提交的文本不应写入。敏感或不认识的参数可能折叠，不能直接复用。

每个身份分区保留至多 300 条筛选记录。应用不读取服务器的历史文件。应用历史与 Shell 自有历史分开，清空一方不会清空另一方。密钥和密文保存在应用私有目录，可读取整个目录的同账号进程仍能解密。请勿将目录交给助手。

### 2. 用刚才的结果追问

在 Mac 已配置模型的终端问「根分区还剩多少空间」，核对命令后回车。看到总结后继续提问，在「引用刚才的结论」旁核对内容与时间。例如引用「根分区还剩 67 GiB」后问「够放 80 GiB 的备份吗」。要是摘取的句子缺少关键事实，请移除引用，手动补充必要数据。

引用仅对同一窗格、同一模型配置的下一次手动提问生效，最多 240 个字符，15 分钟后失效。它不自动附加完整终端、历史或 SQL 查询结果。回复仅供参考，模型提出的下一条命令仍须核对后回车。手动命令用 Tab 按需解读。

### 3. 测试跨标签传输

在自己有读写权限的两个专用测试目录里操作，避免用生产文件试验。单文件上限 1 GiB。

| 操作 | 应看到的结果 |
| --- | --- |
| 选外部目录，把文件拖到远程 | 本机栏显示选中目录名，地址栏 `@/` 代表该目录。底部显示阶段、进度和任务短编号 |
| 关闭文件标签，打开「齿轮 → 任务记录」 | 应用保持运行时传输继续。可按主机、文件名、任务 ID 搜索，核对账号、远程路径和方向 |
| 上传或下载一半时暂停，重启应用，继续传输 | 重新验证同一主机、源文件和暂存前缀。校验会读取已传内容，时间取决于网络。最终摘要和大小匹配才发布 |
| 再向同一目录传同名文件 | 可选「另存版本」，保留旧文件，新文件追加随机编号。没有直接覆盖入口 |
| 取消并确认清理 | 清理确认后才显示已取消。只想移出列表可选「仅移除记录」，它会保留文件并放弃后续清理入口 |
| 显示「待核实」 | 先确认已发布文件及暂存文件情况。此时不能自动重放、续传或再次发布 |

已接收的 Mac 任务在桌面进程内运行。退出应用前先暂停。重启后需手动继续，修改主机或登录配置可能导致旧任务无法恢复。最多保留 100 条记录，优先移除最早的已完成或已取消项。加密记录不包含文件正文，未完成的暂存文件可能包含业务数据。跨设备任务仍需单独的执行机与授权。

### 4. 第一次安装时排查

- 在「齿轮 → 设置 → 本机自检」核对备份工具。检查常见可信安装位置及执行权限。实际版本、连接和备份可用性需另行验证。
- Linux 在新建主机不可用时也能展开自检。按提示检查独立认证账号、服务、UID 与 Secret Service，修复后重新检查。未找到程序只表示标准位置未发现，非标准安装还需核对启动配置。
- Mac 的「助手执行机未连接」说明本版本尚未提供远程配对入口，不影响手动 SSH 与文件传送。Windows 本轮没有新增主机管理或历史服务。

## 开发与验证记录

代码基准为 `work` 的 `6a1962d`。Build 20 的共享代码、桌面和文档分别由 `57ebdf3`、`0bfd7f7`、`9f6ba00` 保存。Build 21 的功能与后续修复基于这些提交。独立检出使用锁文件和 `npm ci`，Rust 复用构建缓存，未从旧工作区复制源码、前端产物或应用数据。下列命令在仓库根目录运行。系统依赖见 [开发指南](../AGENTS.md#验证改动)。

```sh
git status --short
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --locked
node --test tests/status.test.mjs
npm --prefix apps/desktop ci
npm --prefix apps/desktop run offline
npm --prefix apps/desktop run build
npm --prefix apps/desktop test
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --check
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
npm --prefix apps/desktop run tauri -- build --debug --no-bundle
cargo build --locked -p zterminald --example pty_probe
npm --prefix apps/desktop run test:discovery
npm --prefix apps/desktop run test:pty
git status --short
```

常规检查共 **190 项通过**。工作区 Rust 47 项、CLI 与 MCP 进程 7 项、桌面 Rust 43 项、前端 62 项、Chromium 交互 26 项、真实 Bash PTY 5 项。桌面 Rust 默认跳过的两类外部服务测试单独运行，不计入上述数字。

| 补充验证 | 观察 |
| --- | --- |
| `bash tests/openssh/desktop.sh` | 隔离 OpenSSH 的三组协商配置分别通过首次连接及重新启动后的登录。用 Linux 运行桌面 SSH 代码，原生确认由测试替身处理 |
| `bash tests/openssh/run.sh` | 独立账号、锁定、换密与撤权、服务中断恢复、篡改拒绝、清理和目标端独立检查通过。使用默认文件大小 |
| 桌面 SFTP 读写 | 真实 OpenSSH SFTP 子进程。双向各传 512 KiB 后暂停，重载加密记录，续传并逐字节比对。验证同名另存、源文件等长变更、损坏前缀、清理失败与发布结果未知保护 |
| `bash tests/desktop-databases.sh` | 用临时 MySQL 8.4 和 PostgreSQL 17 实例及官方客户端通过真实数据库测试 |
| Linux 原生桌面 | 在隔离的 Xvfb 和 WebKit 中验证真实 Bash、搜索命中及 Esc 返回、无认证服务的修复入口。复现宽松 umask 导致的首次历史写入问题，修复后复测启用、记录、回填及目录和文件权限 |
| zsh 与模型界面 | 回放真实 zsh 5.9 的提示符与命令边界，核对历史、手动 Tab 和自动解读。模型请求使用回环服务或测试替身，未调用用户账户 |
| macOS 测试包 | 分别交叉编译 arm64 和 x86_64，合并为 Universal。检查最低系统版本 13.3、两份代码签名页、资源、嵌入前端及解压后的包。测试包使用临时签名，未经 Apple 公证 |

**未覆盖的环境**包括 Mac 和 Windows 真机、Finder 和 AppKit 的真实交互、实际模型账号、真实生产服务器及休眠期间的任务。Mac 界面自动化使用 Chromium 模拟原生桥。上述命令可复现常规测试与本机调试构建，Mac 测试包另需 SDK、签名工具和打包资源。跨设备交办与真实手册属于后续阶段。
