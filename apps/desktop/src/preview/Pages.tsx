import { liveDatabases } from "../database/client";
import { appBuild } from "../build";
import { CommandText } from "./CommandText";
import { Server, HelpCircle, Settings, Keyboard, FlaskConical, Monitor } from "lucide-react";
import { historyLimit } from "./model";
import { ModelPreferences } from "./ModelPreferences";
import type { ModelSettings } from "./modelSettings";
import { lazy, Suspense, useState } from "react";
import { AuthorizedHosts } from "../AuthorizedHosts";
import { OwnerHosts } from "../OwnerHosts";
import type { SavedHost } from "../owner";
import { localShell, localTerminalSupported, macShortcuts, ownerSupported } from "../owner";
import { findShortcut, newTabShortcut } from "../newTabShortcut";

const ExecutorSettings = lazy(() => import("../ExecutorSettings").then(m => ({default: m.ExecutorSettings})));
const LocalPermissions = lazy(() => import("../ExecutorSettings").then(m => ({default: m.LocalPermissions})));
const McpSettings = lazy(() => import("../McpSettings"));

export function Preferences({
  size,
  resize,
  modelSettings,
  changeModel,
  diagnose,
  openShell, openFiles, visible,
}: {
  size: number;
  resize: (value: number) => void;
  modelSettings?: ModelSettings;
  changeModel: (settings: ModelSettings) => void;
  diagnose: () => void;
  openShell: (host: SavedHost) => void;
  openFiles: (host: SavedHost) => void;
  visible: boolean;
}) {
  const [expanded, expand] = useState(false);
  const [section, switchTo] = useState("general");
  const paired = localTerminalSupported();
  return (
    <div className="subpage utility preferences">
      <div className="page-heading">
        <h2>
          <Settings />
          设置
        </h2>
        <small>
          {section !== "general" ? "本机设置" : localTerminalSupported() ? "本机配置 · 所有终端共用" : <><FlaskConical />模型设置仅供演示，刷新后重置</>}
        </small>
      </div>
      {paired && <nav className="settings-nav" aria-label="设置分类">
        <button aria-pressed={section==="general"} onClick={()=>switchTo("general")}>模型与终端</button>
        <button aria-pressed={section==="servers"} onClick={()=>switchTo("servers")}>服务器</button>
        <button aria-pressed={section==="mcp"} onClick={()=>switchTo("mcp")}>MCP 接入</button>
        <button aria-pressed={section==="executor"} onClick={()=>switchTo("executor")}>执行机与助手</button>
        {ownerSupported() && <button aria-pressed={section==="permissions"} onClick={()=>switchTo("permissions")}>受管主机授权</button>}
      </nav>}
      {paired && section === "servers" && <div className="server-settings">
        <OwnerHosts files={false} settings visible={visible} openShell={openShell} openFiles={openFiles} />
      </div>}
      {paired && <Suspense fallback={<p role="status">正在打开设置…</p>}>
        {section==="mcp" && <McpSettings/>}
        {section==="executor" && <ExecutorSettings/>}
        {ownerSupported() && section==="permissions" && <LocalPermissions/>}
      </Suspense>}
      <div className="settings-standard" hidden={section !== "general"}>
      <ModelPreferences settings={modelSettings} change={changeModel} />
      <h3>
        <Monitor />
        通用设置
      </h3>
      <div className="general-prefs">
        <div className="preference">
          <label htmlFor="pref-font">终端字号</label>
          <select id="pref-font" value={size} onChange={(e) => resize(Number(e.target.value))}>
            {[12, 13, 14, 15, 16, 18].map((n) => (
              <option key={n} value={n}>
                {n} px
              </option>
            ))}
          </select>
        </div>
        <div className="preference">
          <span>{localTerminalSupported() ? "连接与备份工具" : "后台版本"}</span>
          <button className="secondary" onClick={diagnose}>
            <Server />
            {localTerminalSupported() ? "本机自检" : "本机服务"}
          </button>
        </div>
      </div>
      {ownerSupported() && <section className="access-preferences">
        <button className="secondary" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          <Server />受管助手可访问的主机
        </button>
        {expanded && <AuthorizedHosts />}
      </section>}
      </div>
    </div>
  );
}

export function Help() {
  const live = localTerminalSupported();
  const mod = macShortcuts() ? "⌘" : "Ctrl";
  const action = macShortcuts() ? "⌘" : "Ctrl Shift";
  return (
    <div className="subpage utility help">
      <h2>
        <HelpCircle />
        使用帮助
      </h2>
      <small>{appBuild}</small>
      {live ? (
        <>
          <h3>本地终端</h3>
          <p>
            启动后直接进入本机 {localShell()}。点击「＋ → 本地终端」可再开一个独立会话。
            「真实终端」中提交的命令会在对应主机执行。
            试着输入 <code>{localShell()==="PowerShell" ? "Get-Process" : "ls -lah ./"}</code>，观察命令和输出的颜色。
          </p>
          <p>从齿轮菜单选择「搜索终端」，检索当前窗格的滚动内容，回车和 Shift 回车切换匹配，Esc 返回。</p>
          <h3>文档编辑</h3>
          <p>点「齿轮 → 打开本地文档」，或在本地终端按 {macShortcuts() ? "⌘ O" : "Ctrl Shift O"}。可编辑 256 KiB 内的 UTF-8 配置文件、.sh 脚本、Markdown 和 HTML。保存不会运行脚本。选中一段后点「解读」查看本机说明，Markdown 和 HTML 可预览排版。</p>
          {localShell() === "PowerShell" ?
            <p>在 PowerShell 点「打开文件」，用系统窗口选择本机文件。最近 8 个本机版本仅保留在当前标签中，关闭后清除。</p> :
            <p>在本机终端单击文件名或完整路径即可打开。最近 8 个版本加密保存在本机，点击时钟可对比和恢复。</p>}
          <p>个人 SSH 终端按 {action} O 浏览远程文件，也可单击输出中的路径，例如 <code>/etc/nginx/nginx.conf:27</code>。右键可选「在右侧打开」。无法确认目录时请核对路径。</p>
          <p>在「AI 问答与修改」中选择片段和同一主机的相关文件，确认发送后逐个对比，点「应用到草稿」再按 {mod} S 保存。保存不会重载服务。</p>
          <p>点终端底部「配置」定位 Nginx 或 PHP-FPM 的默认配置。在编辑器内先保存再点「检查」。仅在检查通过且可确定活动服务时才能单独确认重载。文件被其他程序修改时会停止保存。</p>
          <h3>命令历史</h3>
          <p>点终端右上角的时钟，选择「启用本次历史」。可按会话或主机查找、回填和清空记录。仅保留最近 300 条，回填后按回车才执行。前导空格、隐藏输入和未能确认的命令不会完整保存。</p>
          <p>个人 SSH 使用普通 Shell 时可新开 Bash 历史标签，原连接保持不变。需要 Bash 4.4 以上的标准单行提示符。启用历史不会打开 AI 诊断。</p>
          <h3>连接远程主机</h3>
          <p>在「设置 → 服务器」管理 SSH 主机，也可从「＋ → 远程主机」或「＋ → 文件传送」添加。最近成功连接的主机排在前面。名称留空时使用地址。</p>
          <p>直接在主机表单输入密码，点小眼睛可短暂查看。保存时自动去掉首尾空白，保留中间的空格。使用 SSH 用户证书时，先在系统窗口选择私钥，再选择对应的 OpenSSH 证书。</p>
          <p>个人主机供终端、文件传送和数据库隧道共用。登录信息和模型密钥在应用数据目录中加密保存。请保护整个目录，能读取其中密钥和数据的程序也能解密凭据。</p>
          {ownerSupported() && <p>个人主机只需在「设置 → MCP 接入」登记 IDE 一次。若要为独立助手账号限制操作范围，可在「本机自检」核对独立认证服务，选择「受管主机」添加主机并授权。受管传输使用系统文件选择器，下载需提供可信 SHA-256，可在「任务记录 → 后台任务」续传或领取。</p>}
            <p>初次连接会询问是否信任服务器。指纹是服务器的身份标识，可以向管理员确认。
              以后会自动检查，身份变化时将停止登录。</p>
            <h3>操作手册</h3>
            <p>开启本次历史后，从时钟点「整理为手册」。成功采纳的 AI 建议会按会话预选，也可补选手动命令和已完成任务。手册独立加密保存在本机，清空历史不会删除已保存的手册。</p>
            <p>从「齿轮 → 操作手册」搜索，例如「按上次的方法巡检磁盘」。选择开启历史的同类终端，核对参数和目标后逐步填入，回车才执行。文件和后台任务须另行操作并确认。</p>
            <h3>MCP 接入与执行机</h3>
            <p>桌面版已内置 MCP，无需另装 CLI。在「设置 → MCP 接入」核对本机 IDE，点击「一键登记」，确认后重载 IDE。现有和新增的个人主机确认 SSH 指纹后，IDE 可直接执行命令、上传和下载。关闭 zterminal 窗口后仍可按需连接。登录凭据留在 zterminal。</p>
            <p>「高级接入」中的 Linux 和 Windows 本机受管模式可由独立助手账号连接本机认证服务。在「设置 → 本机自检」查看账号和启动步骤。维护者在「设置 → 受管主机授权」逐项设置命令、目录、文件与有效期。</p>
            <p>需要跨机操作时，用桌面账号在「设置 → 执行机与助手」配对 Linux 或 Windows 执行机。安装受限公钥、测试连接并启动代理后，复制 MCP 接入码。在独立助手账号的「MCP 接入 → 高级接入」里选择「已配对执行机」并粘贴接入码。执行机维护者需要给接收账号授权。</p>
            <p>无界面时，维护者可运行 <code>zterminald --maintain --help</code> 查看受管主机录入与审批方式。助手运行 <code>zterminal doctor --json</code> 核对可用权限。选择「逐次审批」后，须先提交计划，经维护者核对并批准，再执行原计划。</p>
            <p>关闭桌面不影响已经启动的代理。停止代理后，已受理的任务仍在执行机运行。电脑重启后需要重新启动代理。</p>
            <h3>文件传送</h3>
            <p>在「＋ → 文件传送」选择已保存的主机或新建主机。左侧是本机，右侧是远程。点击地址栏输入目录，按回车跳转。~/ 表示主目录。本机可点「选择目录」打开其他位置，@/ 表示选中的外部目录。</p>
            <p>将左栏或系统文件管理器中的文件拖到右栏上传。点「下载」或拖回左栏都会存进左栏当前目录。要另选位置，右键选「下载到其他目录」。请使用可信的专用目录。</p>
            <p>按住 {mod} 点选多个文件，Shift 连选，{mod} A 全选本页普通文件。点「多选文件」可显示勾选框。单个文件直接传送，多文件先核对清单和目的地，每批最多 96 个，每个最多 1 GiB。点表头排序，右键空白处可新建文件夹。</p>
            <p>右键文件夹选「上传文件夹」或「下载文件夹」，核对相对路径后开始。每次最多 96 项、12 层，包含空目录。不会合并同名目录。请先移出链接和受保护的文件。中途停止会保留已完成的项目。</p>
            <p>双击远程脚本、配置文件或文档，在右侧编辑。本机栏和右侧编辑器可独立折叠、展开，草稿会保留。关闭编辑器前会提示处理未保存的修改。{macShortcuts() ? "其他常见文件支持只读预览，最大 64 MiB。" : "可在系统窗口只读预览小型文本文件。"}</p>
            <p>右键点击本机或远程条目，可选择打开、传送、重命名或删除。按 Shift F10 也能调出菜单。删除须在系统窗口确认，仅支持普通文件或空目录，无法撤销。</p>
            <p>同名时可「另存版本」。关闭标签会丢弃未发送项。已提交的单个任务可在「齿轮 → 任务记录」中暂停、继续或取消。退出应用前请先暂停。结果未知时先核对目标，切勿重复发布。</p>
        </>
      ) : (
        <p>这是离线交互原型。主机、命令、文件、数据表与 AI 回答均为示例。请勿输入密码、私钥或其他敏感信息。</p>
      )}
      {live ? <>
        <h3>在真实终端使用 AI</h3>
        <p>打开齿轮菜单 → 设置，选择提供商，填写基础地址。点击输入 API Key，在系统窗口粘贴密钥。可选择模型或手动填 ID。「测试连接」会实际调用模型，可能产生费用。点击「保存并使用」。</p>
        <p>在本机或 SSH 的常见空提示符输入「占用了多少内存」，即使前面有空格也能提问。看到 ✦ 提问后按回车。英文或以命令名开头的问题可用 ? 开头。自定义提示符或已有命令时按 {action} I，或点底部 AI。</p>
        <p>直接说目标，AI 会选择一条命令或一段脚本，先用一两句话说明做法。需要澄清时直接回答，按 ↑ 修改上一问。单行命令按回车执行，或按 Tab 填入后先编辑。无法确认安全的空白提示符时，只能复制。</p>
        <p>遇到循环或分步处理，可按回车展开脚本。请核对主机、目录和内容，点「执行脚本」或在编辑区按 {macShortcuts() ? "⌘" : "Ctrl"} Enter。脚本在独立进程运行，不能交互输入。未改动的脚本会自动解读筛选后的结果。停止不会撤销已完成的操作。</p>
        <h3>解释命令与解读输出</h3>
        <p>等待时会显示当前动作和已用时间。点击建议旁的「解释命令 {action} E」查看它如何解决问题及可能的影响。再按可收起，回车仍执行原建议。</p>
        <p>自己输入的命令结束后，结果旁会显示灰绿色的「# 按 Tab 解读结果」。按一下 Tab，提示就会换成同样颜色的解读。也可以先选中几行再按 Tab。开始输入下一条命令后，Tab 仍用于 Shell 补全。</p>
        <p>用自然语言提问后，按回车采纳「执行并解读」会自动总结本次结果，先回答你的问题。经 Tab 填入后改过的命令按手动命令处理。继续打字、点击注释外或按 Esc 可以收起。注释不会写入 Shell 或问答历史。</p>
        <p>在同一终端直接追问，AI 会收到最近 15 分钟内最多 3 次自动解读的脱敏结果。发送前可展开查看或点「移除结果」。换话题可从「最近问答」清空对话。换模型或重连后清空。</p>
        <p>手动命令和选区的解读不会自动带入追问。点「引用刚才的结论」可以只把一段结论发送一次。</p>
        <p>解读会将本次可见输出或选中文字（最多 80 行、6 KiB）连同能确认对应的命令、退出码一起发给当前模型。自动解读还会带上原问题和补充条件。仅有 IP 时在本地解读。选中旧输出时不会附上最新命令。内容经过筛选，请避免提交敏感信息。模型调用可能产生费用。</p>
        <h3>自动诊断</h3>
        <p>在模型设置勾选「允许 AI 自动分析命令错误」并保存。已集成的本机 Shell 随即生效，远端需新建 SSH 会话才能使用 Bash 集成。遇到 command not found 时，AI 可根据错误摘要建议修正。若识别出查询意图，会优先回应你的问题。诊断会调用模型，无法使用 Bash 的服务器请保持关闭。</p>
        <p>提问可附带系统版本、架构、Shell、权限和目录类别。开启诊断后还会提交脱敏命令摘要、退出码和可识别的错误或检查结果。模型可继续建议下一步，每一步都需要你按回车。最近六轮问答只留在当前标签，可随时清空。不要在问题中粘贴凭据或敏感日志。</p>
        <h3>命令和输出高亮</h3>
        <p>账号、主机、命令、选项、路径、端口、错误和服务状态分别着色。远端按常见提示符后的单行回显显示。程序自带颜色优先。自定义或多行提示符、全屏程序、隐藏输入可能不着色。</p>
      </> : <>
      <h3>配置 AI 模型</h3>
      <p>
        所有终端共用一个模型。从右上角齿轮进入“设置”，在“模型提供商”下拉框中选择预设或“自定义服务”，核对接口格式与服务器地址。API
        Key 可输入或粘贴测试值（例如 <code>demo</code>），本机回环地址可留空。演示不会发送或保存密钥。
        模型列表会自动加载，也可以直接填写模型 ID。刷新列表时保留手填内容。
      </p>
      <p>
        “检查配置”校验格式，“测试连接”模拟当前模型能否回复。“保存并使用”会将选择应用到后续提问。所有操作均离线演示，刷新页面后重置。可用{" "}
        <code>https://manual.example.com/v1</code> 体验没有列表时手填模型，输入 <code>missing-model</code>{" "}
        体验模型不存在的提示。
      </p>
      <h3>在提示符后直接输入</h3>
      <p>
        输入{" "}
        <code>
          <CommandText text="docker ps" />
        </code>{" "}
        查看容器，输入“这条命令是什么意思”向 AI 提问。命令显示 <code>$</code> 或 <code>%</code>，提问显示{" "}
        <code>✦</code>。点击提示符可以切换这一次输入的用途。
      </p>
      <p>
        输入 <code>? 检查磁盘空间</code>
        ，可以先填入建议命令再回车，或核对目标后模拟执行。成功采纳的建议会按会话汇入手册草稿。输入“保存为手册”或在菜单打开“操作手册”即可整理。问答不进入命令历史。
      </p>
      <p>
        输入{" "}
        <code>
          <CommandText text={'docker ps | grep "web"'} />
        </code>{" "}
        可以观察命令、子命令、管道和字符串的配色。选项、路径、变量及常见 Shell
        关键字也会高亮。颜色只用于阅读，不能验证命令是否正确或可执行。
      </p>
      <h3>查找执行过的命令</h3>
      <p>
        点击每个终端右上角的时钟图标。“本次会话”只看这个终端，“这台主机”可查同一主机的其他会话，也能清空该主机的本机记录。“Shell
        历史”单独显示当前会话的模拟{" "}
        <code>
          <CommandText text="history" />
        </code>
        ，包含启动示例。回填后按回车才执行。
      </p>
      <p>
        允许本机存储时，每台预置主机保留最近 {historyLimit}{" "}
        条记录。只完整保存已知的示例命令，隐藏其他参数，不保存问答或输出。临时主机或存储不可用时，记录仅在本次打开期间保留。
      </p>
      </>}
      <h3>浏览数据库与运行 SQL</h3>
      {liveDatabases() ? <>
        <p>点击「＋ → 数据库管理」，可粘贴主机和端口或无密码、无参数的 MySQL / PostgreSQL 连接串。密码只在系统窗口输入。测试通过后两分钟内可直接连接，勾选保存后登录成功才会写入本机。</p>
        <p>可标记开发、测试或生产环境，搜索或右键已保存的连接进行测试、编辑和复制。选择左侧的数据库和表，双击数据行查看详情。切换数据库会恢复只读。开启写入后可预览并提交行变更。</p>
        <p>在 SQL 控制台选中一条语句，按 Ctrl / ⌘ Enter 执行。每次使用独立连接，修改表结构后可刷新对象树。只读模式仍应配合最小权限的数据库账号。</p>
        <p>导出整表或查询结果为 UTF-8 CSV。导入会按首行字段名追加，\N 代表 NULL。整库备份和空库恢复需要安装官方命令行工具，请只恢复可信备份。</p>
      </> : <>
      <p>
        点击「＋ → 数据库管理」进入只读示例库，展开左侧的库、表与视图。点击表名浏览数据，点击箭头查看字段，或切到“结构”。按列名排序，输入文字筛选行。窄窗格可从左上角打开对象树。
      </p>
      <p>
        在“SQL 控制台”输入查询或选中一条 SQL，点击“运行”或按 Ctrl / ⌘
        Enter。每张表单独保留草稿和结果，关闭标签时清空。 示例库使用本地
        SQLite，只读且不连接主机。PostgreSQL 与 MySQL 用于演示对象层级，不支持各自的专有语法。
      </p>
      </>}
      <h3>标签与分屏</h3>
      <p>
        点击「＋」选择本地终端、远程主机、文件传送或数据库管理。横划、滚轮或左右拖动标签栏可查看更早的标签。将标签拖到窗格边缘分屏，拖到中央切换或交换。拖动分隔线调整比例，双击均分。
      </p>
      <p>
        双击标签临时放大或还原。只剩一个终端时，把标签拖到边缘可新建同主机的独立会话。拖动终端底部手柄可移动窗格，拖回标签栏可收起。打开右上角齿轮菜单，选择“合并为标签”恢复单窗口。
      </p>
      <h3>
        <Keyboard />
        快捷键
      </h3>
      <div className="keys">
        {(live ? [
          ["新建标签", newTabShortcut.label],
          ["搜索终端", findShortcut.label],
          ["在空提示符提问", "中文 / ?"],
          ["随时打开提问", action+" I"],
          ["执行单行命令或展开脚本", "Enter"],
          ["在脚本编辑区执行", (macShortcuts() ? "⌘" : "Ctrl")+" Enter"],
          ["解释待执行的命令", action+" E"],
          ["空提示符下解读结果或选区", "Tab"],
          ["编辑建议或复制", "Tab"],
          ["修改上一问", "↑"],
          ["收起助手，返回终端", "Esc"],
        ] : [
          ["新建标签", newTabShortcut.label],
          ["指定提问", "? 加空格"],
          ["切换 AI 模式", "Ctrl / ⌘ I"],
          ["按命令提交", "Ctrl / ⌘ Enter"],
          ["浏览命令历史", "↑ ↓"],
          ["补全命令", "Tab"],
          ["搜索终端", "Ctrl / ⌘ F"],
          ["清屏", "Ctrl L"],
          ["收起回复或还原", "Esc"],
        ]).map(([text, key]) => (
          <div className="key-row" key={key}>
            <span>{text}</span>
            <kbd>{key}</kbd>
          </div>
        ))}
      </div>
    </div>
  );
}
