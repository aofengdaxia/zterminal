import { macShortcuts } from "./owner";
import { ActionMenu, type MenuPoint, type MenuAction } from "./ActionMenu";
import { editable, FileEditorPanel, OpenDocument } from "./editor/client";
import { useContext, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  Columns2,
  Copy,
  ArrowDownToLine,
  ArrowRight,
  ArrowUpFromLine,
  Check,
  FolderPlus,
  Eye,
  EyeOff,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Link,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  PencilLine,
  RefreshCw,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type { FolderView, Row, Side } from "./useFileDirectory";
import type { FileOperations } from "./useFileOperations";
import { DirectoryNotice, FileNavigation, FilePages, FileSort, fileShortcut } from "./FileNavigation";
import { eligible, formatSize, oversized, selectedFiles, sorted, type Sort } from "./fileBrowser";
import { totalSize } from "./fileQueue";
import type { SavedHost } from "./owner";
import { joinPath, validName } from "./filePaths";

const timestamp = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function EntryIcon({ entry }: { entry: Row }) {
  if (entry.kind === "directory") return <Folder className="fm-folder" />;
  if (entry.kind === "link") return <Link />;
  const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
  if (/^(png|jpeg|jpg|gif|heic|webp|svg)$/.test(ext)) return <FileImage className="fm-image" />;
  if (/^(zip|tar|7z|rar|gz|jar|bz2|xz)$/.test(ext)) return <FileArchive className="fm-archive" />;
  if (/^(sh|zsh|java|py|rs|js|jsx|ts|tsx|toml|sql|yaml|yml|conf|json|ini|html|css)$/.test(ext))
    return <FileCode className="fm-code" />;
  if (/^(txt|log|md|csv|pdf|docx|xlsx|xml)$/.test(ext)) return <FileText className="fm-text" />;
  return <File />;
}

type Props = {
  session: string;
  folder: FolderView;
  host: SavedHost;
  busy: boolean;
  activeDrop: boolean;
  localHidden: boolean;
  toggleLocal: () => void;
  destination?: string;
  actions: FileOperations;
  reconnect: () => void;
  begin: (e: PointerEvent<HTMLButtonElement>, side: Side, rows: Row[]) => void;
};

type Rename = { entry?: Row; name: string };
function NameEditor({
  target,
  disabled,
  edit,
  save,
}: {
  target: Rename;
  disabled: boolean;
  edit: (change?: Rename) => void;
  save: () => void;
}) {
  const { entry, name } = target;
  const valid = validName(name);
  return (
    <form
      className={"fm-rename" + (!entry ? " fm-new" : "")}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && !disabled) save();
      }}
    >
      {entry ? <EntryIcon entry={entry} /> : <FolderPlus />}
      <input
        autoFocus
        aria-label={entry ? "新名称" : "文件夹名称"}
        placeholder={entry ? "输入新名称" : "输入文件夹名称，按回车创建"}
        value={name}
        spellCheck={false}
        disabled={disabled}
        onFocus={(e) => {
          const dot = name.lastIndexOf(".");
          e.target.setSelectionRange(0, entry?.kind === "file" && dot > 0 ? dot : name.length);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            edit();
          }
        }}
        onChange={(e) => edit({ entry, name: e.target.value })}
        aria-invalid={!!name && !valid}
        title={!valid && name ? "名称不能包含斜杠、控制字符，或超过 255 字节" : undefined}
      />
      <button title={entry ? "保存名称" : "创建文件夹"} disabled={disabled || !valid}>
        <Check />
      </button>
      <button
        type="button"
        title={entry ? "取消重命名" : "取消新建"}
        disabled={disabled}
        onClick={() => edit()}
      >
        <X />
      </button>
    </form>
  );
}

export function FilePane({
  session, folder, host, busy, activeDrop, actions, reconnect, begin, localHidden, toggleLocal, destination,
}: Props) {
  const { side, dir, home, loading, error, read, refresh } = folder;
  const { uploadable, downloadable, upload, send, act, create } = actions;
  const local = side === "local";
  const place = dir?.label ? "本机 · " + dir.label : "本机";
  const label = local ? "本机" : "远程";
  const [query, search] = useState<string>();
  const [hidden, toggle] = useState(false);
  const [selection, select] = useState<Row[]>([]);
  const [showChecks, setChecks] = useState(false);
  const anchor = useRef<Row | undefined>(undefined);
  const [sort, order] = useState<Sort>({ key: "name", desc: false });
  const [rename, edit] = useState<Rename>();
  const [menu, setMenu] = useState<{ at: MenuPoint; entry?: Row }>();
  const [copyNotice, reportCopy] = useState("");
  const current = dir?.path ?? home;
  const navigating = busy || loading;
  const disabled = navigating || folder.unresolved;
  const writable = !!dir && (local ? !!dir.folder : current !== "/");
  const canSend = local ? uploadable : downloadable;
  const canSelect = (row: Row) => eligible(row) && writable && (!local || !!row.token);
  const rows = sorted(
    (dir?.entries ?? []).filter(
      (row) =>
        (hidden || !row.name.startsWith(".") || query?.startsWith(".")) &&
        row.name.toLowerCase().includes(query?.toLowerCase() ?? ""),
    ),
    sort,
  );
  const selectableFiles = local || actions.hasDestination;
  const transferable = selectableFiles ? rows.filter(canSelect) : [];
  // Keep selection scoped to the directory page, while actions (including
  // menus and drag) can only consume the currently visible rows.
  const hiddenSelection = selection.filter(row => !rows.includes(row) && canSelect(row));
  const checked = rows.filter((row) => selection.includes(row));
  const picked = checked.filter((row) => transferable.includes(row));
  const focused = checked.length === 1 ? checked[0] : undefined;
  const multiple = picked.length > 1;
  const changeable = (entry: Row) =>
    writable && (!local || !!entry.token) && ["file", "directory"].includes(entry.kind);
  const canChange = !rename && !!focused && !disabled && changeable(focused);
  const openable = (entry: Row) =>
    entry.kind === "directory" ||
    (entry.kind === "file" && writable && entry.bytes !== null && (!local || !!entry.token));
  const canBatch = !!picked.length && canSend && !disabled;
  const all = !!transferable.length && picked.length === transferable.length;
  const sendLabel = (local ? "上传" : "下载") + (hiddenSelection.length ? "可见所选" : "所选");
  const Send = local ? ArrowUpFromLine : ArrowDownToLine;
  const openDocument = useContext(OpenDocument);
  const panel = useContext(FileEditorPanel);
  useEffect(() => {
    if (!copyNotice) return;
    const timer = setTimeout(() => reportCopy(""), 2400);
    return () => clearTimeout(timer);
  }, [copyNotice]);
  function reset() {
    select([]);
    anchor.current = undefined;
    edit(undefined);
    setMenu(undefined);
  }
  useEffect(() => {
    reset();
  }, [dir]);
  useEffect(() => {
    if (actions.queue?.side === side && actions.queue.phase === "done") reset();
  }, [actions.queue?.phase, actions.queue?.side, side]);
  useEffect(() => {
    // A range must not start on a different view of the page.
    anchor.current = undefined;
    edit((current) => (current?.entry ? undefined : current));
    setMenu(undefined);
  }, [query, hidden]);
  useEffect(() => {
    search(undefined);
  }, [dir?.path]);
  useEffect(() => {
    if (disabled) setMenu(undefined);
  }, [disabled]);

  function open(entry: Row, beside = !local) {
    if (!dir || disabled || !openable(entry)) return;
    if (entry.kind === "directory") void read(joinPath(current, entry.name));
    else if (editable(entry.name) && (!local || entry.token)) {
      openDocument(
        local
          ? { op: "local", session, token: entry.token! }
          : { op: "remote", host, path: joinPath(current, entry.name) },
        { beside },
      );
    } else void act(side, entry, { op: "preview" });
  }
  function choose(entry: Row, add = false, range = false) {
    setMenu(undefined);
    edit(undefined);
    if (!canSelect(entry) || !selectableFiles) {
      if (!add && !range) {
        select([entry]);
        anchor.current = undefined;
      }
      return;
    }
    const next = selectedFiles(transferable, picked, entry, anchor.current, range, add);
    select(add || range ? [...hiddenSelection, ...next] : next);
    if (!range || !anchor.current) anchor.current = entry;
  }
  function selectAll(value: boolean) {
    reset();
    select(value ? [...hiddenSelection, ...transferable] : hiddenSelection);
    if (value) anchor.current = transferable[0];
  }
  function context(at: MenuPoint, entry?: Row) {
    if (disabled || !dir) return;
    edit(undefined);
    if (!entry) reset();
    else if (!checked.includes(entry)) choose(entry);
    setMenu({ at, entry });
  }
  function newFolder() {
    if (!writable || disabled) return;
    reset();
    search(undefined);
    edit({ name: "" });
  }
  async function saveName(change: Rename) {
    const { entry, name } = change;
    if (entry) {
      if (name === entry.name || (await act(side, entry, { op: "rename", name }))) edit(undefined);
    } else if (await create(side, name)) {
      edit(undefined);
      if (name.startsWith(".")) toggle(true);
    }
  }
  function keys(e: KeyboardEvent<HTMLElement>) {
    if (
      disabled ||
      e.defaultPrevented ||
      e.nativeEvent.isComposing ||
      (e.target as Element).closest("input,form,[role=menu]")
    )
      return;
    const cmd = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (cmd && key === "a") selectAll(true);
    else if (cmd && key === "f") search("");
    else if (cmd && e.shiftKey && key === "n") newFolder();
    else if (key === "escape" && (selection.length || showChecks)) {
      reset();
      setChecks(false);
    }
    else {
      fileShortcut(e, folder, disabled);
      return;
    }
    e.stopPropagation();
    e.preventDefault();
  }
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      reportCopy("已复制");
    } catch {
      reportCopy("复制失败");
    }
  }
  function menuItems(entry?: Row): MenuAction[] {
    if (!entry)
      return [
        { label: "新建文件夹", icon: FolderPlus, shortcut: macShortcuts() ? "⇧ ⌘ N" : "Ctrl Shift N", disabled: !writable, run: newFolder },
        local
          ? { label: "选择本机目录", icon: FolderOpen, run: () => void read(null, [], "choose") }
          : { label: "上传文件", icon: ArrowUpFromLine, disabled: !uploadable, run: () => void upload() },
        { label: "刷新目录", icon: RefreshCw, run: () => void refresh() },
        { label: "全选可传输文件", icon: ListChecks, shortcut: macShortcuts() ? "⌘ A" : "Ctrl A", disabled: !transferable.length, run: () => selectAll(true) },
        {
          label: hidden ? "隐藏以点开头的文件" : "显示隐藏文件",
          icon: hidden ? EyeOff : Eye,
          run: () => toggle(!hidden),
        },
        ...(!local ? [{ label: "复制远程路径", icon: Link, run: () => void copy(current) }] : []),
      ];
    if (multiple)
      return [
        { label: sendLabel, icon: Send, disabled: !canBatch, run: () => void send(side, picked) },
        { label: "复制名称", icon: Copy, run: () => void copy(picked.map((r) => r.name).join("\n")) },
        ...(!local
          ? [
              {
                label: "复制远程路径",
                icon: Link,
                run: () => void copy(picked.map((r) => joinPath(current, r.name)).join("\n")),
              },
            ]
          : []),
        { label: "取消选择", icon: X, run: reset },
      ];
    const isDocument = entry.kind === "file" && editable(entry.name);
    const items: MenuAction[] = [
      {
        label: entry.kind === "file" && !isDocument ? "快速查看" : "打开",
        icon: entry.kind === "directory" ? FolderOpen : isDocument ? FileCode : Eye,
        shortcut: isDocument && !local ? "" : "↵",
        disabled: !openable(entry),
        run: () => open(entry, false),
      },
    ];
    if (isDocument)
      items.push({
        label: "在右侧打开",
        icon: Columns2,
        shortcut: local ? "⌥ ↵" : "↵",
        disabled: !openable(entry),
        run: () => open(entry, true),
      });
    if (entry.kind === "directory") {
      items.push({
        label: local ? "上传文件夹…" : "下载文件夹…",
        icon: Send,
        disabled: !changeable(entry) || !canSend,
        run: () => void send(side, [entry]),
      });
    }
    if (entry.kind === "file") {
      items.push({
        label: local ? "上传" : "下载",
        icon: Send,
        disabled: !canSelect(entry) || !canSend,
        run: () => void send(side, [entry]),
      });
      if (!local)
        items.push({
          label: "下载到其他目录…",
          icon: FolderOpen,
          disabled: !canSelect(entry) || actions.blocked,
          run: () => void send(side, [entry], true),
        });
    }
    items.push({ label: "复制名称", icon: Copy, separate: true, run: () => void copy(entry.name) });
    if (!local)
      items.push({ label: "复制远程路径", icon: Link, run: () => void copy(joinPath(current, entry.name)) });
    items.push(
      {
        label: "重命名",
        icon: PencilLine,
        shortcut: "F2",
        disabled: !changeable(entry),
        run: () => edit({ entry, name: entry.name }),
      },
      {
        label: "删除",
        icon: Trash2,
        danger: true,
        separate: true,
        shortcut: macShortcuts() ? "⌘ ⌫" : "Delete",
        disabled: !changeable(entry),
        run: () => void act(side, entry, { op: "delete" }),
      },
    );
    return items;
  }
  return (
    <section
      data-file-side={side}
      className="fm-pane"
      hidden={local && localHidden}
      aria-label={label + "文件"}
      aria-busy={loading}
      onKeyDown={keys}
    >
      <header className="fm-title">
        {(local || localHidden) && (
          <button
            className="fm-toggle"
            aria-label={local ? "折叠本机栏" : "展开本机栏"}
            disabled={local && folder.unresolved}
            title={local ? "折叠本机栏" : "展开本机栏" + (destination ? " · 下载到 " + destination : "")}
            aria-expanded={!localHidden}
            onClick={toggleLocal}
          >
            {local ? <PanelLeftClose /> : <PanelLeftOpen />}
          </button>
        )}
        {!local && <Server />}
        <strong
          title={
            local
              ? place
              : host.profile.alias +
                " · " +
                host.profile.login +
                "@" +
                host.profile.address +
                ":" +
                host.profile.port
          }
        >
          {local ? place : host.profile.alias}
        </strong>
        {!local && <span className="fm-protocol">SFTP</span>}
        <div className="fm-tools">
          <button
            title="新建文件夹"
            aria-label="新建文件夹"
            disabled={disabled || !writable}
            onClick={newFolder}
          >
            <FolderPlus />
          </button>
          <button
            disabled={disabled}
            aria-pressed={hidden}
            title={hidden ? "隐藏以点开头的文件" : "显示隐藏文件"}
            onClick={() => toggle(!hidden)}
          >
            {hidden ? <Eye /> : <EyeOff />}
          </button>
          <button
            title="筛选本页"
            aria-pressed={query !== undefined}
            disabled={disabled}
            onClick={() => search(query === undefined ? "" : undefined)}
          >
            <Search />
          </button>
          {local ? (
            <button
              title="选择本机目录"
              aria-label="选择目录"
              className="fm-pick"
              disabled={navigating}
              onClick={() => void read(null, [], "choose")}
            >
              <FolderOpen />
              <span>选择目录</span>
            </button>
          ) : (
            <button
              title="选择本机文件上传 · 可多选"
              className="fm-upload"
              aria-label="上传文件"
              disabled={!uploadable}
              onClick={() => void upload()}
            >
              <ArrowUpFromLine />
              <span>上传文件</span>
            </button>
          )}
          {!local && panel && !panel.expanded && (
            <button className="fm-toggle" title={"展开右侧编辑器 · " + panel.name}
              aria-label="展开右侧编辑器" onClick={panel.toggle}>
              <PanelRightOpen />
            </button>
          )}
        </div>
      </header>
      {!local && localHidden && destination && (
        <button className="fm-destination" title={"展开本机栏 · 下载到 " + destination} onClick={toggleLocal}>
          <ArrowDownToLine /> 下载到 <span>{destination}</span>
        </button>
      )}
      <nav className="fm-address" aria-label={label + "导航"}>
        <FileNavigation folder={folder} disabled={navigating} />
      </nav>
      {query !== undefined && (
        <div className="fm-filter">
          <Search />
          <input
            value={query}
            onChange={(e) => search(e.target.value)}
            autoFocus
            aria-label={"筛选" + label + "文件"}
            disabled={disabled}
            placeholder="输入名称筛选本页"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                search(undefined);
                e.stopPropagation();
              }
            }}
          />
          <button title="关闭筛选" disabled={disabled} onClick={() => search(undefined)}>
            <X />
          </button>
        </div>
      )}
      {hiddenSelection.length > 0 && <div className="fm-hidden-selected">
        <span role="status">{hiddenSelection.length} 项已选但隐藏，本次不传</span>
        <button disabled={disabled} onClick={() => {
          if (hiddenSelection.some(row => row.name.startsWith("."))) toggle(true);
          search(undefined);
        }}>显示全部</button>
        <button title="取消全部选择" aria-label="取消全部选择" disabled={disabled} onClick={reset}><X /></button>
      </div>}
      <DirectoryNotice folder={folder} disabled={navigating} reconnect={local ? undefined : reconnect} />
      {!error && dir && ((!local && current === "/") || (local && dir.can_download === false)) && (
        <div className="fm-restricted">
          {local
            ? "此目录允许其他账号写入，请选择独占的本机目录接收下载。"
            : "根目录仅供浏览，进入子目录后可传送文件。"}
        </div>
      )}
      {rename && !rename.entry && (
        <NameEditor target={rename} disabled={disabled} edit={edit} save={() => void saveName(rename)} />
      )}
      <div
        className="fm-list"
        data-checks={showChecks}
        key={current + ":" + folder.pages.length}
        onClick={(e) => {
          if (e.target === e.currentTarget && !disabled) reset();
        }}
        onContextMenu={(e) => {
          if ((e.target as Element).closest(".fm-row")) return;
          e.preventDefault();
          context({ x: e.clientX, y: e.clientY, trigger: e.currentTarget });
        }}
      >
        <div className="fm-head">
          {showChecks && <input
            type="checkbox"
            aria-label="全选本页可传输文件"
            title="全选本页可传输文件"
            disabled={disabled || !transferable.length}
            checked={all}
            ref={(el) => {
              if (el) el.indeterminate = !all && picked.length > 0;
            }}
            onChange={(e) => selectAll(e.target.checked)}
          />}
          <div className="fm-grid">
            <FileSort sort={sort} change={order} />
          </div>
          <button
            className="fm-multi"
            title={showChecks ? "隐藏勾选框 · 保留已选文件" : macShortcuts() ? "显示勾选框 · 也可按住 ⌘ 点选、Shift 连选、⌘ A 全选" : "显示勾选框 · 也可按住 Ctrl 点选、Shift 连选、Ctrl A 全选"}
            aria-label="多选文件"
            aria-pressed={showChecks}
            disabled={disabled || (!showChecks && !transferable.length)}
            onClick={() => setChecks(!showChecks)}
          >
            <ListChecks /><span>{showChecks ? "完成" : "多选"}</span>
          </button>
        </div>
        {rows.map((entry) => {
          const directory = entry.kind === "directory";
          const selected = checked.includes(entry);
          const tip = directory
            ? "双击打开目录"
            : openable(entry)
              ? editable(entry.name)
                ? local ? "双击编辑 · 按住 " + (macShortcuts() ? "Option" : "Alt") + " 在右侧打开" : "双击在右侧编辑 · 右键可单独打开"
                : "双击快速查看"
              : "该项仅可查看信息";
          const selectable = canSelect(entry);
          const canDrag = selectable && canSend;
          const elsewhere = !local && !actions.hasDestination;
          const group = selected && multiple;
          const title = group
            ? sendLabel + " " + picked.length + " 项"
            : (local ? "上传到远程 · " : elsewhere ? "下载到其他目录 · " : "下载到 " + destination + " · ") + entry.name;
          return (
            <div
              className={"fm-row" + (selected ? " selected" : "")}
              key={entry.name}
              onContextMenu={(e) => {
                const trigger = e.currentTarget.querySelector<HTMLButtonElement>(".fm-entry");
                if (!trigger) return;
                e.preventDefault();
                context({ x: e.clientX, y: e.clientY, trigger }, entry);
              }}
            >
              {rename?.entry === entry ? (
                <NameEditor
                  target={rename}
                  disabled={disabled}
                  edit={edit}
                  save={() => void saveName(rename)}
                />
              ) : (
                <>
                  {showChecks && (selectable && selectableFiles ? (
                    <input
                      type="checkbox"
                      aria-label={"选择 " + entry.name}
                      disabled={disabled}
                      readOnly
                      checked={selected}
                      onClick={(e) => choose(entry, !e.shiftKey, e.shiftKey)}
                    />
                  ) : (
                    <i className="fm-spacer" />
                  ))}
                  <button
                    className="fm-entry fm-grid"
                    title={entry.name + " · " + tip}
                    aria-label={entry.name}
                    aria-pressed={selected}
                    aria-haspopup="menu"
                    aria-expanded={menu?.entry === entry}
                    disabled={disabled}
                    draggable={false}
                    onPointerDown={(e) => {
                      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || !canDrag) return;
                      begin(e, side, group ? picked : [entry]);
                    }}
                    onClick={(e) => choose(entry, e.metaKey || e.ctrlKey || (showChecks && !e.shiftKey), e.shiftKey)}
                    onDoubleClick={(e) => {
                      if (!e.metaKey && !e.ctrlKey && !e.shiftKey) open(entry, !local || e.altKey);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || disabled) return;
                      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                        e.preventDefault();
                        const { left, bottom } = e.currentTarget.getBoundingClientRect();
                        context({ x: left + 24, y: bottom, trigger: e.currentTarget }, entry);
                        return;
                      }
                      if (e.key === "Enter") {
                        e.preventDefault();
                        open(entry, !local || e.altKey);
                      }
                      if (e.key === " " && selectable) {
                        e.preventDefault();
                        choose(entry, true, e.shiftKey);
                      }
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const row = e.currentTarget.closest(".fm-row")!;
                        const target =
                          e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
                        const next = rows[rows.indexOf(entry) + (e.key === "ArrowDown" ? 1 : -1)];
                        if (next) {
                          target?.querySelector<HTMLButtonElement>(".fm-entry")?.focus();
                          choose(next, false, e.shiftKey);
                        }
                      }
                      if (e.key === "F2" && changeable(entry) && !multiple) {
                        e.preventDefault();
                        choose(entry);
                        edit({ entry, name: entry.name });
                      }
                      if (
                        (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) &&
                        canChange &&
                        selected
                      ) {
                        e.preventDefault();
                        void act(side, entry, { op: "delete" });
                      }
                    }}
                  >
                    <span className="fm-name">
                      <EntryIcon entry={entry} />
                      <span>{entry.name}</span>
                    </span>
                    <span>
                      {entry.kind === "link"
                        ? "软链接"
                        : directory || entry.bytes === null
                          ? "—"
                          : formatSize(entry.bytes)}
                    </span>
                    <time>{entry.modified === null ? "—" : timestamp.format(entry.modified * 1000)}</time>
                  </button>
                  {entry.kind === "file" && (
                    <button
                      className="fm-send"
                      disabled={disabled || !selectable || (elsewhere ? actions.blocked : !canSend) || (group && !canBatch)}
                      title={selectable ? title : "仅支持可信目录内不超过 1 GiB 的普通文件"}
                      onClick={() => void send(side, group ? picked : [entry], elsewhere)}
                    >
                      {local ? <ArrowRight /> : <ArrowDownToLine />}
                      <span>{oversized(entry) ? "超限" : group ? "所选" : local ? "上传" : elsewhere ? "另存" : "下载"}</span>
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
        {!rows.length && !error && (
          <div className="fm-empty">
            {loading ? (
              "正在读取目录…"
            ) : query ? (
              "本页没有匹配项"
            ) : dir?.entries.length ? (
              <button onClick={() => toggle(true)}>本页只有隐藏项，点击显示</button>
            ) : (
              <>
                <FolderOpen />
                <span>目录为空</span>
                <small>{local ? "从远程栏拖入文件下载" : localHidden ? "从系统文件管理器拖入文件上传" : "从左栏或系统文件管理器拖入文件上传"}</small>
              </>
            )}
          </div>
        )}
        {dir?.truncated && <p className="fm-truncated">部分名称无法显示，或已达到目录扫描上限。</p>}
      </div>
      {menu && !disabled && (!menu.entry || checked.includes(menu.entry)) && (
        <ActionMenu
          at={menu.at}
          title={
            label +
            " · " +
            (menu.entry && multiple ? picked.length + " 个文件" : (menu.entry?.name ?? "当前目录"))
          }
          actions={menuItems(menu.entry)}
          close={() => setMenu(undefined)}
        />
      )}
      <footer className="fm-actions">
        {multiple ? (
          <>
            <strong>
              {picked.length} 项 <span>· {formatSize(totalSize(picked))}</span>
            </strong>
            <button className="fm-selected-send" disabled={!canBatch} onClick={() => void send(side, picked)}>
              <Send />
              {sendLabel}
            </button>
            <button title="取消选择" aria-label="取消选择" disabled={disabled} onClick={reset}>
              <X />
            </button>
          </>
        ) : (
          <>
            <button
              aria-label="打开"
              title="打开选中项"
              disabled={disabled || !!rename || !focused || !openable(focused)}
              onClick={() => focused && open(focused)}
            >
              <FolderOpen />
              <span>打开</span>
            </button>
            <button
              aria-label="重命名"
              title="重命名选中项 · F2"
              disabled={!canChange}
              onClick={() => focused && edit({ entry: focused, name: focused.name })}
            >
              <PencilLine />
              <span>重命名</span>
            </button>
            <button
              aria-label="删除"
              title="删除选中项"
              className="fm-delete"
              disabled={!canChange}
              onClick={() => focused && void act(side, focused, { op: "delete" })}
            >
              <Trash2 />
              <span>删除</span>
            </button>
          </>
        )}
        {copyNotice && <span role="status">{copyNotice}</span>}
        <div className="fm-pages">
          <FilePages folder={folder} disabled={disabled} count={rows.length} />
        </div>
      </footer>
      {activeDrop && (
        <div className="file-drop">
          {local ? <ArrowDownToLine /> : <ArrowUpFromLine />}
          <strong>{local ? "松开下载到本机" : "松开上传到远程"}</strong>
          <code>{current}</code>
        </div>
      )}
    </section>
  );
}
