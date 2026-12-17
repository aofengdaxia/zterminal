import { CommandText } from "./CommandText";
import { Server, HelpCircle, Settings, Keyboard, FlaskConical, Monitor } from "lucide-react";
import { historyLimit } from "./model";
import { ModelPreferences } from "./ModelPreferences";
import type { ModelSettings } from "./modelSettings";

export function Preferences({
  size,
  resize,
  modelSettings,
  changeModel,
  diagnose,
}: {
  size: number;
  resize: (value: number) => void;
  modelSettings?: ModelSettings;
  changeModel: (settings: ModelSettings) => void;
  diagnose: () => void;
}) {
  return (
    <div className="subpage utility preferences">
      <div className="page-heading">
        <h2>
          <Settings />
          设置
        </h2>
        <small>
          <FlaskConical />
          离线演示，刷新后重置
        </small>
      </div>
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
          <span>后台版本</span>
          <button className="secondary" onClick={diagnose}>
            <Server />
            本机服务
          </button>
        </div>
      </div>
    </div>
  );
}

export function Help() {
  return (
    <div className="subpage utility help">
      <h2>
        <HelpCircle />
        使用帮助
      </h2>
      <p>
        这是离线交互原型。主机、命令、文件、数据表与 AI 回答均为示例。请勿输入密码、私钥或其他敏感信息。
      </p>
      <h3>配置 AI 模型</h3>
      <p>
        所有终端共用一个模型。从右上角齿轮进入“设置”，在“模型提供商”下拉框中选择预设或“自定义服务”，核对接口格式与服务器地址。API
        Key 只需手动输入演示码 <code>demo</code>
        ，本机回环地址可留空。模型列表会自动加载，也可以直接填写模型 ID。刷新列表时保留手填内容。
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
      <h3>浏览数据库与运行 SQL</h3>
      <p>
        点击「＋」选择“数据库”和主机，展开左侧的库、表与视图。点击表名浏览数据，点击箭头查看字段，或切到“结构”。按列名排序，输入文字筛选行。窄窗格可从左上角打开对象树。
      </p>
      <p>
        在“SQL 控制台”输入查询或选中一条 SQL，点击“运行”或按 Ctrl / ⌘
        Enter。每张表单独保留草稿和结果，关闭标签时清空。 示例库使用本地
        SQLite，只读且不连接主机。PostgreSQL 与 MySQL 用于演示对象层级，不支持各自的专有语法。
      </p>
      <h3>标签与分屏</h3>
      <p>
        点击「＋」创建终端、文件或数据库标签。横划、滚轮或左右拖动标签栏可查看更早的标签。将标签拖到窗格边缘分屏，拖到中央切换或交换。拖动分隔线调整比例，双击均分。
      </p>
      <p>
        双击标签临时放大或还原。只剩一个终端时，把标签拖到边缘可新建同主机的独立会话。拖动终端底部手柄可移动窗格，拖回标签栏可收起。打开右上角齿轮菜单，选择“合并为标签”恢复单窗口。
      </p>
      <h3>
        <Keyboard />
        快捷键
      </h3>
      <div className="keys">
        {[
          ["新建标签", "Ctrl / ⌘ K"],
          ["指定提问", "? 加空格"],
          ["切换 AI 模式", "Ctrl / ⌘ I"],
          ["按命令提交", "Ctrl / ⌘ Enter"],
          ["浏览命令历史", "↑ ↓"],
          ["补全命令", "Tab"],
          ["搜索终端", "Ctrl / ⌘ F"],
          ["清屏", "Ctrl L"],
          ["收起回复或还原", "Esc"],
        ].map(([text, key]) => (
          <div className="key-row" key={key}>
            <span>{text}</span>
            <kbd>{key}</kbd>
          </div>
        ))}
      </div>
    </div>
  );
}
