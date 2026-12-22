import { appBuild } from "../build";
import { isTauri } from "@tauri-apps/api/core";
import { liveDatabases } from "../database/client";
import { findShortcut, newTabShortcut } from "../newTabShortcut";
import { OpenDocument, shortcut, supported } from "../editor/client";
import { useContext, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Columns2,
  Clipboard,
  Database,
  Eraser,
  FilePenLine,
  FlaskConical,
  FolderClosed,
  GripVertical,
  History,
  Maximize2,
  Minimize2,
  PanelTop,
  Plus,
  Rows2,
  Search,
  Server,
  Settings,
  Signal,
  SquareTerminal,
  X,
} from "lucide-react";
import icon from "../../icon.svg";
import { OwnerHosts } from "../OwnerHosts";
import { ownerSupported, localShell, localTerminalSupported, personalHost, type SavedHost } from "../owner";
import type { Host } from "./model";
import type { Tab, ResourceKind, ToolKind, TabKind, Edge } from "./layout";
import { Distro, Metric } from "./Visuals";
import { DropPreview, type BeginDrag } from "./Docking";

export const kindNames: Record<TabKind, string> = {
  editor: "文档编辑",
  shell: "真实终端",
  sftp: "文件传送",
  terminal: "终端",
  files: "文件",
  database: "数据库",
  books: "操作手册",
  tasks: "任务记录",
  settings: "设置",
  help: "帮助",
};
const icons = {
  editor: FilePenLine,
  shell: SquareTerminal,
  sftp: FolderClosed,
  terminal: SquareTerminal,
  files: FolderClosed,
  database: Database,
  books: BookOpen,
  tasks: History,
  settings: Settings,
  help: CircleHelp,
};
const tools: ToolKind[] = ["books", "tasks", "settings", "help"];

export function tabTitle(tab: Tab, host: Host) {
  if (tab.kind === "editor") return (tab.dirty ? "● " : "") + tab.file.name + " · " + (tab.target?.profile.alias ?? (tab.file.demo ? "示例" : "本机"));
  if (tab.kind === "database" && tab.databaseLabel) return tab.databaseLabel + (tab.number>1 ? " · "+tab.number : "");
  const name = tab.kind === "sftp" ? "文件 · " + tab.target.profile.alias :
    tab.kind === "shell" ? (tab.target ? tab.target.profile.alias : "本地 " + localShell()) :
    tab.kind === "terminal"
      ? (localTerminalSupported() ? "演示 · " : "") + host.name
      : tab.kind === "database" ? (liveDatabases() ? "数据库管理" : "数据库管理 · 示例库") : tab.kind === "files"
        ? kindNames[tab.kind] + " · " + host.name
        : kindNames[tab.kind];
  return name + (tab.number > 1 ? " · " + tab.number : "");
}

export function TabStrip({
  liveTasks,
  tabs,
  active,
  visible,
  get,
  choose,
  remove,
  add,
  openTool,
  begin,
  returning,
  search,
  clear,
  copy,
  split,
  merge,
  zoom,
  toggleZoom,
  hasSplit,
}: {
  liveTasks: boolean;
  tabs: Tab[];
  active: Tab;
  visible: string[];
  get: (id: string) => Host;
  choose: (id: string) => void;
  remove: (id: string) => void;
  add: () => void;
  openTool: (kind: ToolKind) => void;
  begin: BeginDrag;
  returning: boolean;
  search: () => void;
  clear: () => void;
  copy: () => void;
  split: (side: Edge) => void;
  merge: () => void;
  zoom: boolean;
  toggleZoom: () => void;
  hasSplit: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const menuBox = useRef<HTMLDivElement>(null);
  const remoteFileHost = active.kind === "shell" && personalHost(active.target) ? active.target : null;
  const rail = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const el = rail.current!;
    const bar = el.parentElement!;
    const observer = new ResizeObserver(() => {
      // Account for the space gained by hiding both arrows when the tabs fit.
      const excess = el.scrollWidth - el.clientWidth;
      const arrow = bar.querySelector<HTMLElement>(".shift");
      const reserved = arrow ? 2 * (arrow.offsetWidth + parseFloat(getComputedStyle(bar).columnGap)) : 0;
      setOverflow(excess > reserved + 1);
    });
    observer.observe(el);
    observer.observe(bar);
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY))
        return;
      e.preventDefault();
      el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 24 : 1);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", wheel);
      observer.disconnect();
    };
  }, [tabs]);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active.id, tabs, overflow]);
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      if (!menuBox.current?.contains(e.target as Node)) setMenu(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        setMenu(false);
      }
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape, true);
    };
  }, [menu]);
  const scroll = (direction: number) =>
    rail.current?.scrollBy({ left: direction * rail.current.clientWidth * 0.8, behavior: "smooth" });
  // The native overlay is present in both dev and packaged Mac windows.
  // Tauri's direct-hit regions leave tab gestures and controls to React.
  const openDocument = useContext(OpenDocument);
  const dragRegion = isTauri() && localShell() === "zsh" ? "true" : undefined;
  return (
    <header className="tabs" data-tauri-drag-region={dragRegion}>
      <img className="app-logo" width="25" height="25" src={icon} alt="zterminal" title={appBuild} draggable={false}
        data-tauri-drag-region={dragRegion} />
      {overflow && (
        <button className="icon-btn shift" title="较早的标签" onClick={() => scroll(-1)}>
          <ChevronLeft />
        </button>
      )}
      <div className="tab-scroll" ref={rail}>
        {tabs.map((t) => {
          const host = get(t.host),
            label = tabTitle(t, host),
            Icon = icons[t.kind];
          const closable = tabs.length > 1 || "target" in t || (t.kind === "database" && liveDatabases());
          return (
            <div
              key={t.id}
              ref={t.id === active.id ? selected : null}
              className={
                "tab " + (t.id === active.id ? "active" : visible.includes(t.id) ? "visible" : "")
              }
            >
              <button
                className="tab-name"
                aria-pressed={t.id === active.id}
                title={label + (t.kind==="editor" && t.target ? " · "+t.location : "") + " · 拖到窗格边缘分屏"}
                onClick={() => choose(t.id)}
                onDoubleClick={hasSplit ? toggleZoom : undefined}
                onPointerDown={(e) => begin(e, t.id)}
                onAuxClick={(e) => {
                  if (e.button === 1 && closable) remove(t.id);
                }}
              >
                {t.kind === "terminal" ? <Distro host={host} size={16} /> : <Icon />}
                <span>{label}</span>
              </button>
              {closable && (
                <button className="icon-btn tab-x" title={"关闭 " + label} onClick={() => remove(t.id)}>
                  <X />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {overflow && (
        <button className="icon-btn shift" title="较新的标签" onClick={() => scroll(1)}>
          <ChevronRight />
        </button>
      )}
      <button
        className="icon-btn open-tab"
        title="新建标签"
        aria-keyshortcuts={newTabShortcut.aria}
        onClick={add}
      >
        <Plus />
      </button>
      <div className="spacer" data-tauri-drag-region={dragRegion} />
      {"target" in active ? (
        <div className="demo-sign live-sign" title="操作会影响真实主机">
          <Signal /><span>{kindNames[active.kind]}</span>
        </div>
      ) : active.kind==="books" && (ownerSupported() || localTerminalSupported()) ? (
        <div className="demo-sign live-sign" title="手册保存在本机"><BookOpen/><span>本机手册</span></div>
      ) : active.kind === "database" && liveDatabases() ? (
        <div className="demo-sign live-sign" title="连接后将操作真实数据库">
          <Database /><span>真实数据库</span>
        </div>
      ) : active.kind === "settings" && localTerminalSupported() ? (
        <div className="demo-sign live-sign" title="模型列表和测试将访问配置的服务">
          <Settings /><span>本机设置</span>
        </div>
      ) : liveTasks ? (
        <div className="demo-sign live-sign" title="管理文件传输与已授权的后台任务">
          <Signal />
          <span>真实任务</span>
        </div>
      ) : (
        <button className="demo-sign" title="查看演示帮助" onClick={() => openTool("help")}>
          <FlaskConical />
          <span>演示模式</span>
        </button>
      )}
      <div className="menu-anchor" ref={menuBox}>
        <button
          type="button"
          className="icon-btn app-menu"
          title="工作区菜单"
          aria-label="工作区菜单"
          aria-expanded={menu}
          onClick={() => setMenu(!menu)}
        >
          <Settings />
        </button>
        {menu && (
          <div className="menu-popup" onClick={() => setMenu(false)}>
            <button onClick={add}>
              <Plus />
              新建标签<kbd>{newTabShortcut.label}</kbd>
            </button>
            {remoteFileHost && (
              <button onClick={() => openDocument({op:"address",host:remoteFileHost})}>
                <FilePenLine />打开远程文件<kbd>{shortcut}</kbd>
              </button>
            )}
            {(supported() || !localTerminalSupported()) && (
              <button onClick={() => openDocument({op:"pick"})}><FilePenLine />
                {supported() ? <>打开本地文档{!remoteFileHost && <kbd>{shortcut}</kbd>}</> : "文档编辑示例"}
              </button>
            )}
            {tools.slice(0, 2).map((kind) => (
              <ToolButton key={kind} kind={kind} open={openTool} />
            ))}
            <hr />
            {active.kind === "shell" && (
              <button onClick={search}><Search />搜索终端<kbd>{findShortcut.label}</kbd></button>
            )}
            {active.kind === "terminal" && (
              <>
                <button onClick={search}>
                  <Search />
                  搜索终端<kbd>Ctrl F</kbd>
                </button>
                <button onClick={clear}>
                  <Eraser />
                  清屏<kbd>Ctrl L</kbd>
                </button>
                {active.host !== "local" && (
                  <button onClick={copy}>
                    <Clipboard />
                    复制连接地址
                  </button>
                )}
                <hr />
              </>
            )}
            <button onClick={() => split("right")}>
              <Columns2 />
              向右分屏
            </button>
            <button onClick={() => split("bottom")}>
              <Rows2 />
              向下分屏
            </button>
            {hasSplit && (
              <>
                <button onClick={toggleZoom}>
                  {zoom ? <Minimize2 /> : <Maximize2 />}
                  {zoom ? "还原窗口" : "放大当前窗口"}
                </button>
                <button onClick={merge}>
                  <PanelTop />
                  合并为标签
                </button>
              </>
            )}
            <hr />
            {tools.slice(2).map((kind) => (
              <ToolButton key={kind} kind={kind} open={openTool} />
            ))}
          </div>
        )}
      </div>
      {returning && <DropPreview zone="strip" />}
    </header>
  );
}

function ToolButton({ kind, open }: { kind: ToolKind; open: (k: ToolKind) => void }) {
  const Icon = icons[kind];
  return (
    <button onClick={() => open(kind)}>
      <Icon />
      {kindNames[kind]}
    </button>
  );
}
export function NewTab({
  kind, change, hosts, tabs, connect, openShell, openFiles, add,
}: {
  kind: ResourceKind;
  change: (k: ResourceKind) => void;
  hosts: Host[];
  tabs: Tab[];
  connect: (host: Host, kind: ResourceKind) => void;
  openShell: (host: SavedHost | null) => void;
  openFiles: (host: SavedHost) => void;
  add: () => void;
}) {
  const openDocument = useContext(OpenDocument);
  const local = hosts.find((h) => h.id === "local")!;
  const live = localTerminalSupported();
  return (
    <>
      <div className="resource-types" role="group" aria-label="新建标签类型">
        <button onClick={() => live ? openShell(null) : connect(local, "terminal")}>
          <SquareTerminal />本地终端
        </button>
        <button aria-pressed={kind === "terminal"} onClick={() => change("terminal")}>
          <Server />远程主机
        </button>
        <button aria-pressed={kind === "files"} onClick={() => change("files")}>
          <FolderClosed />文件传送
        </button>
        <button title={liveDatabases() ? "连接 MySQL 或 PostgreSQL" : "打开离线示例库"} onClick={() => connect(local, "database")}>
          <Database />数据库管理
        </button>
      </div>
      {kind === "files" && (supported() || !live) && <button className="secondary doc-open" onClick={()=>openDocument({op:"pick"})}>
        <FilePenLine />{live ? "打开本地文档" : "文档编辑示例"}</button>}
      {localTerminalSupported() || ownerSupported() ? (
        <OwnerHosts files={kind === "files"} openShell={openShell} openFiles={openFiles} />
      ) : (
        <Connections
          key={kind}
          hosts={hosts.filter((h) => h.id !== "local")}
          openHosts={tabs.filter((t) => t.kind === kind).map((t) => t.host)}
          connect={(h) => connect(h, kind)}
          add={add}
        />
      )}
    </>
  );
}
function Connections({
  hosts,
  openHosts,
  connect,
  add,
}: {
  hosts: Host[];
  openHosts: string[];
  connect: (h: Host) => void;
  add: () => void;
}) {
  const [query, search] = useState("");
  const [index, move] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => ref.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  const list = ["本地", "生产环境", "开发与测试"].flatMap((group) =>
    hosts.filter(
      (h) =>
        h.group === group &&
        [h.name, h.address, h.user, h.os, group]
          .join(" ")
          .toLowerCase()
          .includes(query.toLowerCase().trim()),
    ),
  );
  return (
    <>
      <div className="host-search">
        <Search />
        <input
          ref={ref}
          aria-label="搜索主机"
          placeholder="搜索名称、地址或环境"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            move(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !list.length) return;
            if (e.key === "Enter") connect(list[index]);
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const next = (index + (e.key === "ArrowUp" ? -1 : 1) + list.length) % list.length;
              move(next);
              document
                .getElementById("connection-" + list[next].id)
                ?.scrollIntoView({ block: "nearest" });
            }
          }}
        />
        {query && (
          <button
            className="icon-btn"
            title="清除搜索"
            onClick={() => {
              search("");
              move(0);
              ref.current?.focus();
            }}
          >
            <X />
          </button>
        )}
      </div>
      <div className="host-picker">
        {list.map((h, i) => (
          <div key={h.id}>
            {h.group !== list[i - 1]?.group && <h3>{h.group}</h3>}
            <button
              id={"connection-" + h.id}
              onMouseMove={() => move(i)}
              className={"host-row" + (i === index ? " highlighted" : "")}
              onClick={() => connect(h)}
            >
              <Distro host={h} />
              <b>{h.name}</b>
              <small>{h.id === "local" ? "zsh" : h.address}</small>
              <span className="spacer" />
              {openHosts.includes(h.id) && (
                <span className="running">
                  <Check />
                  已打开
                </span>
              )}
              <ArrowUpRight />
            </button>
          </div>
        ))}
        {!list.length && <p>没有匹配的主机</p>}
      </div>
      <button className="create-host secondary" onClick={add}>
        <Plus />
        新建主机
      </button>
    </>
  );
}

export function Status({
  host,
  tab,
  begin,
  copy,
}: {
  host: Host;
  tab: Tab;
  begin: BeginDrag;
  copy: () => void;
}) {
  return (
    <footer className="metrics">
      <button
        className="grip"
        title="拖动窗格分屏，拖回标签栏收起"
        onPointerDown={(e) => begin(e, tab.id)}
      >
        <GripVertical />
      </button>
      <button
        className="address"
        title={host.id === "local" ? host.name : host.user + "@" + host.address + ":22 · 点击复制"}
        onClick={copy}
      >
        <i className="dot online" />
        <span>{tabTitle(tab, host)}</span>
      </button>
      {host.group === "生产环境" && <span className="env-tag">生产</span>}
      <span className="spacer" />

      <Metric
        title="CPU"
        value={host.cpu}
        color="#a394ff"
        points={[4, 5, 5, 7, 5, 9, 6, 8, 14, 5, 8, 7, 10, 6, 16, 8, 7, 11, 5, 8, 6]}
      />
      <Metric
        title="内存"
        value={host.memory}
        color="#49d2b0"
        points={[6, 7, 6, 9, 8, 10, 9, 10, 13, 10, 10, 9, 9, 7, 9, 9, 12, 8, 6, 9, 8]}
      />
      <Metric
        title="磁盘"
        value={host.disk}
        color="#65b3f7"
        points={[5, 6, 6, 6, 8, 8, 9, 8, 10, 9, 9, 9, 9, 12, 10, 11, 9, 10, 10, 10, 11]}
      />

      <span className="shell-type">{host.id === "local" ? "zsh" : "bash"}</span>
      <span className="latency">
        <Signal />
        {host.latency ? host.latency + " ms" : "本地"}
      </span>
    </footer>
  );
}
