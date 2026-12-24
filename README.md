<div align="center">
  <img src="site/icon.svg" width="68" alt="">
  <h1>zterminal</h1>
  <p><strong>你和 AI 共用的终端</strong></p>
  <p>在一个窗口里管理本地 Shell、SSH、文件和数据库。<br>通过内置 MCP，让 Codex 和 Claude Code 使用你已验证的 SSH 连接。</p>
  <p>
    <a href="https://aofengdaxia.github.io/zterminal/">项目首页</a> ·
    <a href="https://aofengdaxia.github.io/zterminal/demo/">在线体验</a> ·
    <a href="https://github.com/aofengdaxia/zterminal/releases/tag/v0.1.0-build.42">下载 Build 42</a> ·
    <a href="GUIDE.md">使用指南</a> ·
    <a href="LICENSE">MIT</a>
  </p>
</div>

[![zterminal 分屏演示。左侧检查容器，右侧观察内存并向 AI 提问。](site/terminal.png)](https://aofengdaxia.github.io/zterminal/demo/)

## 第一次使用

[在浏览器中试用](https://aofengdaxia.github.io/zterminal/demo/)时，拖动一个标签到窗口右侧就可以分屏。点「＋」试试文件传送或数据库管理。演示只使用示例数据，请勿输入真实凭据。连接自己的服务器请安装桌面版。

| 系统 | 下载 0.1.0 · Build 42 | 安装方式 |
| --- | --- | --- |
| macOS 13.3+ | [Apple 芯片 · arm64](https://github.com/aofengdaxia/zterminal/releases/download/v0.1.0-build.42/zterminal-0.1.0-build42-macos-arm64.zip) | 解压，将应用拖入「应用程序」，从访达重新打开 |
| macOS 13.3+ | [Intel · x86_64](https://github.com/aofengdaxia/zterminal/releases/download/v0.1.0-build.42/zterminal-0.1.0-build42-macos-x86_64.zip) | 解压，将应用拖入「应用程序」，从访达重新打开 |
| Windows 10 1809+ | [x64 安装程序](https://github.com/aofengdaxia/zterminal/releases/download/v0.1.0-build.42/zterminal-0.1.0-build42-windows-x64-setup.exe) | 需要 WebView2 运行时，安装后从开始菜单打开 |
| Linux | [x86_64 DEB](https://github.com/aofengdaxia/zterminal/releases/download/v0.1.0-build.42/zterminal-0.1.0-build42-linux-x86_64.deb) | Debian 12 或兼容系统，在下载目录运行 `sudo apt install ./zterminal-0.1.0-build42-linux-x86_64.deb` |

三端桌面版均包含 MCP。测试版 Mac 应用使用临时签名，未经 Apple 公证。Windows 安装包未签名。安装前请核对下载来源与 [SHA256SUMS](https://github.com/aofengdaxia/zterminal/releases/download/v0.1.0-build.42/SHA256SUMS)。

## 本次更新

- [管理服务器](docs/build42.md)　在「设置 → 服务器」查看最近成功连接的主机。密码可以直接粘贴在表单里，点眼睛查看。保存时自动去掉首尾空白。
- [追问执行结果](docs/build41.md)　同一终端里可以接着上一次执行结果提问，发送前可查看或移除将要引用的片段。
- [Mac 原生运行](docs/build40.md)　Apple 芯片和 Intel 分开下载，底栏显示本地 zsh 的运行架构。已登记 MCP 的用户升级时请保留原应用名称和位置。
- [自然语言脚本与 MCP 自检](docs/build39.md)　AI 可根据任务选择单条命令或多行脚本。展开脚本核对后再执行。Codex 显示「未就绪」时，可在「设置 → MCP 接入」自检。

## 在终端里完成一次排查

假设服务偶尔变慢，想确认是不是内存不够。

1. 通过「＋ → 远程主机」保存连接，首次登录时核对 SSH 指纹。拖动标签分屏，一边看日志，一边执行检查。
2. 可以自己输入 `free -h`，在出现提示时按 Tab 解读输出。也可以[配置模型](GUIDE.md#终端高亮与-ai)后，用自然语言询问「还有多少可用内存」。核对 AI 建议的命令，确认执行后查看结果摘要。
3. 如果需要调整配置，从文件面板打开 `nginx.conf` 或 `php.ini`，选中相关段落请 AI 解释。确认差异再保存。也可以直接编辑 Shell 脚本、Markdown 和 HTML。
4. 检查数据库时，打开「＋ → 数据库管理」。MySQL 和 PostgreSQL 新连接默认只读，可浏览表、执行 SQL、开启写入后批量编辑。备份和恢复需要相应的[官方客户端工具](docs/database.md)。

## 让 Codex 和 Claude Code 帮忙

在「设置 → MCP 接入」里核对客户端，点击「一键登记」并重载 IDE，然后发出这样的请求。

> 用 zterminal 查看测试机上哪个分区剩余空间最少。只读取磁盘用量，不修改文件。

助手可以通过内置 MCP 调用已保存的连接，无需另装 CLI 或把 SSH 密码、私钥发给模型。电脑保持唤醒和联网即可，锁屏或关闭桌面窗口后仍可调用。新增个人主机并验证指纹后，让助手重新列出主机即可。

**请只登记信任的客户端。** [个人接入](docs/build37.md)允许客户端上传下载文件，并以 SSH 账号的完整权限执行命令。范围包括当前和以后新增的所有已验证个人主机。个人模式信任同一系统账号，IDE 可能自动批准操作。需要隔离账号和审批时，请使用[受管模式](docs/headless-quickstart.md)。

## 本地开发

桌面端使用 Rust、Tauri 2、React、TypeScript 和 xterm.js。浏览器原型可用 Node.js 22.12+ 的 22 系列或 Node.js 24+ 运行。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop run dev
```

构建项目首页和交互演示可在仓库根目录运行 `bash scripts/build-pages.sh`。将生成的 `dist/pages/` 内容部署到 GitHub Pages 的 `gh-pages` 分支根目录即可。

[构建真实桌面端](GUIDE.md#启动桌面开发环境) · [系统架构](docs/architecture.md) · [各平台功能与验证情况](docs/implementation-status.md) · [开发约定](AGENTS.md) · [反馈问题](https://github.com/aofengdaxia/zterminal/issues)

[MIT 许可证](LICENSE) · Copyright © 2026 Shiyu Zhang
