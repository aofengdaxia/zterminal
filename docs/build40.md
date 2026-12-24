# Build 40 · Mac 原生架构与分包

## 选择安装包

在苹果菜单中打开「关于本机」。两种安装包均要求 macOS 13.3 及以上，包含同一架构的桌面程序与 MCP，无需另装命令行工具。

| 这台 Mac | 安装包后缀 | 本地终端底栏 |
| --- | --- | --- |
| Apple 芯片，包括 M4 Pro | `macos-arm64.zip` | `本机 · zsh · arm64` |
| Intel 处理器 | `macos-x86_64.zip` | `本机 · zsh · x86_64` |

按 `⌘Q` 完全退出 zterminal，解压后用访达替换「应用程序」中的旧版。若之前已登记 Codex 或 Claude Code，请沿用原应用的名称和路径，例如 `/Applications/zterminal 2.app`。请保留包内两个可执行文件的原名。重新打开应用并重载 IDE 的 MCP，必要时按 [Build 39](build39.md) 做一次自检。测试包使用临时签名，未经 Apple 公证。

已有通用版的用户也可先退出应用，在访达中选中它，按 `⌘I` 打开「显示简介」。如有「使用 Rosetta 打开」，取消勾选后从访达启动。Apple 芯片专用包只有 arm64 可执行文件。

## 分别核对应用、Shell 和 Python

1. 在「活动监视器」的「种类」列查看正在运行的 zterminal。Apple 芯片原生进程显示为 Apple。确认版本时打开 zterminal 齿轮菜单中的「帮助」。
2. 新建一个**本地终端**。底栏显示启动时的 zsh 架构。已检测到转译时会额外显示 `Rosetta 2`。在 SSH 中执行下面的命令只会检查服务器。

```sh
/usr/bin/uname -m
/usr/sbin/sysctl -in sysctl.proc_translated
```

`arm64` 表示当前会话启动的系统命令以 Apple 芯片原生架构运行。第二条输出 `1` 表示检测到 Rosetta 转译。部分系统没有该项，空白或单独的 `x86_64` 都不足以证明启用了转译。早期版本给 AI 的摘要采用 zsh 的 `$MACHTYPE`，仅凭对话中的判断无法确认进程架构。

如果暂时不能重启应用，在 Apple 芯片 Mac 的本地终端执行 `/usr/bin/arch -arm64 /bin/zsh -l`，可以临时打开一个原生子 Shell。用 `/usr/bin/uname -m` 核对，执行 `exit` 返回原会话。底栏记录的是原会话启动时的架构，进入子 Shell 不会更新此标记。

3. 如果你在使用 PyTorch，请进入实际训练环境，使用启动训练的同一个 Python 解释器检查。

```sh
python3 -c 'import platform; print(platform.machine())'
python3 -c 'import torch; print(torch.backends.mps.is_available())'
```

如果 Shell 显示 `arm64` 而 Python 显示 `x86_64`，请改用原生 arm64 Python，使用该解释器新建虚拟环境并安装项目依赖。更换终端不会转换已有的 Python 或虚拟环境。MPS 是否可用还取决于系统、PyTorch 构建与运行环境。实际训练需要让模型和数据使用 MPS 设备。

## 开发与验收

[打包脚本](../apps/desktop/scripts/macos-package.py)使用 `--arch split` 生成两个独立压缩包。`--arch arm64` 和 `--arch x86_64` 只需要各自架构的构建产物。省略参数时保留原有通用包。打包时校验主程序和 MCP 的架构与文件名标注完全一致，签名后再次检查。构建入口见[开发指南](../GUIDE.md#制作-macos-桌面包)。

在 Mac 上解压后可用以下命令核对包内文件，按实际安装名称调整路径。单架构包的两个文件应只显示相同的一个架构。

```sh
app='/Applications/zterminal.app'
/usr/bin/file "$app/Contents/MacOS/zterminal" "$app/Contents/MacOS/zterminal-mcp"
/usr/bin/codesign --verify --strict --deep "$app"
```
