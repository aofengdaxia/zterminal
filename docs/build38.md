# Build 38 · macOS 上识别当前应用内的 MCP

Finder 在保留多个副本时会自动加编号。旧版只检查固定的 `/Applications/zterminal.app`，所以即使已经把 `zterminal 2.app` 拖到「应用程序」，仍可能找不到内置 MCP。Build 38 从正在运行的主程序定位相邻的 `Contents/MacOS/zterminal-mcp`。个人主机和高级接入都支持带编号、空格或中文的应用名。

本次修复面向 macOS。Windows 和 Linux 的登记流程见[个人主机接入](build37.md)。

## 安装后登记

1. 先结束需要保留的终端任务，按 ⌘Q 退出旧版。解压通用测试包，用访达将整个应用放到系统或个人主目录的「应用程序」中。允许保留旧副本，无需手动改名。
2. 从访达打开刚安装的副本。悬停在左上角图标或进入齿轮 → 帮助，确认显示 **Build 38**。
3. 进入齿轮 → 设置 → MCP 接入，核对 Codex、Claude Code 等客户端，点「一键登记」并确认。已有有效登记时可直接重载 IDE 的 MCP。使用个人主机不需要进入「高级接入」。
4. 让 IDE 调用 `zterminal_status` 和 `zterminal_list_hosts`。若还没有主机，可以先登记，再正常添加主机并确认 SSH 指纹。授权范围、文件目录和停用方式见 [个人主机接入](build37.md)。

一键登记会将已验证的完整路径写入 IDE 的本机用户配置。登记后请保留该副本的位置和名称。更新时直接替换对应副本即可。若要换位置，先从原副本移除对应 IDE 登记，再用新副本登记。遇到不同的同名配置时会保留原配置，避免把其他接入方式改成个人权限。

## 仍有提示时

| 界面诊断码 | 操作 |
| --- | --- |
| `mac_location`、`mac_translocated`、`mac_relaunch` | 当前窗口可能仍来自下载目录、系统临时副本或已移动的旧应用。按 ⌘Q 完全退出，从「应用程序」打开新版，检查版本号。 |
| `mac_missing`、`mac_bundle` | 重新解压并替换整个应用。内置 MCP 随桌面版提供，无需另装命令行工具。 |
| `mac_not_executable`、`mac_permissions` | 使用访达解压完整包，检查当前账号是否可以访问并运行应用。允许只给本人执行权限。 |
| `mac_unsafe`、`mac_owner` | 使用原始包，检查是否存在链接、文件归属不一致或其他用户可写的目录。不要放宽系统安全设置。 |
| `mac_path` | 请避开美元符号、百分号、反引号和控制字符。这些字符可能被 IDE 解释为变量。 |
| 检测正常，但启动验证失败 | 检查系统是否拦截组件启动。确认使用同一版本的桌面程序和内置 MCP，点「重新检测」后再登记。 |

反馈问题时提供版本号和诊断码即可，无需提供用户名、安装路径、服务器地址、密码或 IDE 配置。自定义路径只在原生层用于检查和登记。手动配置示例中的 `zterminal-mcp` 是占位名称，需换成当前应用内程序的绝对路径。

## 开发验收

在 Unix 环境运行 `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked executor::macos_mcp`，覆盖多副本、权限、链接、目录边界和临时启动位置。要用实际 ZIP 测试，把应用解压到临时的 `Applications` 目录，保留一份 `zterminal 2.app`，再执行以下命令。此项检查直接使用归档中的程序文件，无需执行 Mach-O。

```sh
ZTERMINAL_TEST_MAC_APP="$PWD/Applications/zterminal 2.app" \
  cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked \
  executor::macos_mcp::tests::packaged_macos_app_finds_its_own_executable -- --exact --ignored
```

在 Mac 测试机使用已安装的应用复测。下列命令需要 Python 的 `cryptography` 包，使用临时主目录检查签名、个人 MCP 协议、自动发现主机和撤销，不写入日常 IDE 配置。

```sh
python3 tests/desktop-mcp.py '/Applications/zterminal 2.app'
```

最后用访达启动该副本，在测试账号确认个人和高级两个接入页面都能识别 MCP，核对自动登记的路径含正确的副本编号。测试包支持 macOS 13.3 及以上的 Apple 芯片和 Intel Mac，采用临时签名，未经 Apple 公证。
