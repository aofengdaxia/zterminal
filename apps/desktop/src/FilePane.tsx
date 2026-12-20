import { editable, OpenDocument } from "./editor/client";
import { useContext, useEffect, useState, type PointerEvent } from "react";
import { ArrowDownToLine, ArrowRight, ArrowUp, ArrowUpFromLine, Check, ChevronLeft, ChevronRight, Eye, EyeOff,
  File, FileArchive, FileCode, FileImage, FileText, Folder, FolderOpen, Home, Link, Monitor,
  PencilLine, RefreshCw, Search, Server, Trash2, X } from "lucide-react";
import type { Action, FolderView, Row, Side } from "./MacFileManager";
import type { SavedHost } from "./owner";
import { FileAddress } from "./FileAddress";
import { isRoot, joinPath, resolveAddress, validName } from "./filePaths";

export function formatSize(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KiB";
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MiB";
  return (n / 1073741824).toFixed(1) + " GiB";
}
const timestamp = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

function EntryIcon({ entry }: { entry: Row }) {
  if (entry.kind === "directory") return <Folder className="fm-folder" />;
  if (entry.kind === "link") return <Link />;
  const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
  if (/^(png|jpeg|jpg|gif|heic|webp|svg)$/.test(ext)) return <FileImage className="fm-image" />;
  if (/^(zip|tar|7z|rar|gz|jar|bz2|xz)$/.test(ext)) return <FileArchive className="fm-archive" />;
  if (/^(sh|zsh|java|py|rs|js|jsx|ts|tsx|toml|sql|yaml|yml|conf|json|ini|html|css)$/.test(ext)) return <FileCode className="fm-code" />;
  if (/^(txt|log|md|csv|pdf|docx|xlsx|xml)$/.test(ext)) return <FileText className="fm-text" />;
  return <File />;
}

type Props = {
  session: string; folder: FolderView; host: SavedHost; busy: boolean; activeDrop: boolean;
  uploadable: boolean; downloadable: boolean; upload: () => void; reconnect: () => void;
  begin: (e: PointerEvent<HTMLButtonElement>, side: Side, entry: Row) => void;
  act: (side: Side, entry: Row, action: Action) => Promise<boolean>;
  transfer: (side: Side, entry: Row, direct: boolean) => void;
};

export function FilePane({ session, folder, host, busy, activeDrop, uploadable, downloadable, upload, reconnect, begin, act, transfer }: Props) {
  const { side, dir, home, loading, error, pages, read, refresh, clear } = folder;
  const local = side === "local";
  const place = dir?.label ? "本机 · " + dir.label : "本机";
  const label = local ? "本机" : "远程";
  const [query, search] = useState<string>();
  const [hidden, toggle] = useState(false);
  const [selected, select] = useState<Row>();
  const [rename, edit] = useState<string>();
  useEffect(() => {
    select(undefined);
    edit(undefined);
  }, [dir]);
  useEffect(() => { search(undefined); }, [dir?.path]);

  const current = dir?.path ?? home;
  const disabled = busy || loading;
  const writable = local || current !== "/";
  const rows = dir?.entries.filter(row => (hidden || !row.name.startsWith(".") || query?.startsWith(".")) &&
    row.name.toLowerCase().includes(query?.toLowerCase() ?? ""));
  const focused = selected && rows?.includes(selected) ? selected : undefined;
  const canChange = rename === undefined && !!focused && writable && !disabled && ["file", "directory"].includes(focused.kind);
  const openable = (entry: Row) => entry.kind === "directory" ||
    (entry.kind === "file" && writable && entry.bytes !== null);
  const movable = (entry: Row) => entry.kind === "file" && entry.bytes !== null && entry.bytes <= 1073741824 &&
    writable && (local ? uploadable && !!entry.token : true);
  const openDocument = useContext(OpenDocument);
  function open(entry: Row, beside = false) {
    if (!dir || disabled || !openable(entry)) return;
    if (entry.kind === "directory") void read(joinPath(current, entry.name));
    else if (editable(entry.name) && (!local || entry.token)) {
      openDocument(local ? {op:"local", session, token:entry.token!}
        : {op:"remote", host, path:joinPath(current,entry.name)}, {beside});
    } else void act(side, entry, { op: "preview" });
  }
  function choose(entry: Row) {
    edit(undefined);
    select(entry);
  }
  return (
    <section data-file-side={side} className="fm-pane" aria-label={label + "文件"} aria-busy={loading}>
      <header className="fm-title">
        {local ? <Monitor /> : <Server />}
        <strong title={local ? place : host.profile.alias + " · " + host.profile.login + "@" + host.profile.address + ":" + host.profile.port}>{local ? place : host.profile.alias}</strong>
        {!local && <span className="fm-protocol">SFTP</span>}
        <div className="fm-tools">
          <button disabled={disabled} aria-pressed={hidden} title={hidden ? "隐藏以点开头的文件" : "显示隐藏文件"}
            onClick={() => { toggle(!hidden); select(undefined); edit(undefined); }}>{hidden ? <Eye /> : <EyeOff />}</button>
          <button title="筛选本页" aria-pressed={query !== undefined}
            onClick={() => search(query === undefined ? "" : undefined)}><Search /></button>
          {local ? <button title="选择本机目录" aria-label="选择目录" className="fm-pick" disabled={disabled}
            onClick={() => void read(null, [], true)}><FolderOpen /><span>选择目录</span></button>
            : <button title="选择本机文件上传" className="fm-upload" aria-label="上传文件" disabled={!uploadable} onClick={upload}>
              <ArrowUpFromLine /><span>上传文件</span>
            </button>}
        </div>
      </header>
      <nav className="fm-address" aria-label={label + "导航"}>
        <button title="起始目录" disabled={disabled} onClick={() => void read(null)}><Home /></button>
        <button title="上一级" disabled={disabled || isRoot(current)}
          onClick={() => void read(resolveAddress("..", current, home))}><ArrowUp /></button>
        <FileAddress local={local} current={current} home={home} disabled={disabled} navigate={to => void read(to)} />
        <button title="刷新目录" disabled={disabled} onClick={() => void refresh()}>
          <RefreshCw className={loading ? "fm-spin" : ""} />
        </button>
      </nav>
      {query !== undefined && <div className="fm-filter"><Search />
        <input value={query} onChange={e => search(e.target.value)} autoFocus aria-label={"筛选" + label + "文件"}
          placeholder="输入名称筛选本页" onKeyDown={e => { if (e.key === "Escape") { search(undefined); e.stopPropagation(); } }} />
        <button title="关闭筛选" onClick={() => search(undefined)}><X /></button>
      </div>}
      {error && <div className="fm-error" role="alert"><span>{error}</span>
        {!local && <button disabled={busy} onClick={reconnect}>重新连接</button>}
        <button title="关闭提示" onClick={clear}><X /></button>
      </div>}
      <div className="fm-list" key={current + ":" + pages.length}>
        <div className="fm-head fm-grid"><span>名称</span><span>大小</span><span>修改时间</span></div>
        {rows?.map(entry => {
          const folder = entry.kind === "directory";
          const selected = entry === focused;
          const tip = folder ? "双击打开目录" : openable(entry) ? (editable(entry.name) ? "双击编辑 · 按住 Option 在右侧打开" : "双击快速查看") : "该项仅可查看信息";
          const canDrag = movable(entry) && (local || downloadable);
          const canSend = movable(entry) && !disabled;
          return (
            <div className={"fm-row" + (selected ? " selected" : "")} key={entry.name}>
              {selected && rename !== undefined ?
                <form className="fm-rename" onSubmit={e => {
                  e.preventDefault();
                  if (disabled || !validName(rename)) return;
                  if (rename === entry.name) edit(undefined);
                  else void act(side, entry, { op: "rename", name: rename }).then(ok => { if (ok) edit(undefined); });
                }}>
                  <EntryIcon entry={entry} />
                  <input autoFocus aria-label="新名称" value={rename} spellCheck={false} disabled={busy}
                    onFocus={e => {
                      const dot = entry.name.lastIndexOf(".");
                      e.target.setSelectionRange(0, !folder && dot > 0 ? dot : entry.name.length);
                    }}
                    onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); edit(undefined); } }}
                    onChange={e => edit(e.target.value)} aria-invalid={!validName(rename)} />
                  <button title="保存名称" disabled={disabled || !validName(rename)}><Check /></button>
                  <button type="button" title="取消重命名" onClick={() => edit(undefined)}><X /></button>
                </form> : <>
                  <button className="fm-entry fm-grid" title={entry.name + " · " + tip} aria-label={entry.name}
                    aria-pressed={selected} disabled={disabled} draggable={false}
                    onPointerDown={e => {
                      if (e.button !== 0) return;
                      choose(entry);
                      if (canDrag) begin(e, side, entry);
                    }}
                    onClick={() => choose(entry)} onDoubleClick={e => open(entry, e.altKey)}
                    onKeyDown={e => {
                      if (e.nativeEvent.isComposing || disabled) return;
                      if (e.key === "Enter") { e.preventDefault(); open(entry, e.altKey); }
                      if (e.key === "F2" && writable && openable(entry)) { e.preventDefault(); select(entry); edit(entry.name); }
                      if ((e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) && canChange && selected) {
                        e.preventDefault();
                        void act(side, entry, { op: "delete" });
                      }
                    }}>
                    <span className="fm-name"><EntryIcon entry={entry} /><span>{entry.name}</span></span>
                    <span>{entry.kind === "link" ? "软链接" : folder || entry.bytes === null ? "—" : formatSize(entry.bytes)}</span>
                    <time>{entry.modified === null ? "—" : timestamp.format(entry.modified * 1000)}</time>
                  </button>
                  {entry.kind === "file" && <button className="fm-send" disabled={!canSend}
                    title={canSend ? (local ? "上传 " : "下载 ") + entry.name : "仅支持可信目录内不超过 1 GiB 的普通文件"}
                    onClick={() => transfer(side, entry, false)}>
                    {local ? <><ArrowRight /><span>上传</span></> : <><ArrowDownToLine /><span>下载</span></>}
                  </button>}
                </>}
            </div>
          );
        })}
        {!rows?.length && !error && <div className="fm-empty">
          {loading ? "正在读取目录…" : query ? "本页没有匹配项" : dir?.entries.length ?
            <button onClick={() => toggle(true)}>本页只有隐藏项，点击显示</button> :
            <><FolderOpen /><span>目录为空</span><small>{local ? "从右栏拖入文件下载" : "从左栏或 Finder 拖入文件上传"}</small></>}
        </div>}
        {dir?.truncated && <p className="fm-truncated">部分名称无法显示，或已达到目录扫描上限。</p>}
      </div>
      <footer className="fm-actions">
        <button aria-label="打开" title="打开选中项" disabled={disabled || rename !== undefined || !focused || !openable(focused)} onClick={() => focused && open(focused)}>
          <FolderOpen /><span>打开</span>
        </button>
        <button aria-label="重命名" title="重命名选中项 · F2" disabled={!canChange} onClick={() => edit(focused?.name)}>
          <PencilLine /><span>重命名</span>
        </button>
        <button aria-label="删除" title="删除选中项" className="fm-delete" disabled={!canChange} onClick={() => focused && void act(side, focused, { op: "delete" })}>
          <Trash2 /><span>删除</span>
        </button>
        <div className="fm-pages">
          {pages.length > 0 || dir?.next ? <>
            <button title="上一页" disabled={disabled || !pages.length} onClick={() => void read(current, pages.slice(0, -1))}><ChevronLeft /></button>
            <span>第 {pages.length + 1} 页</span>
            <button title="下一页" disabled={disabled || !dir?.next} onClick={() => dir?.next && void read(current, [...pages, dir.next])}><ChevronRight /></button>
          </> : <span>{rows?.length ?? 0} 项</span>}
        </div>
      </footer>
      {activeDrop && <div className="file-drop">
        {local ? <ArrowDownToLine /> : <ArrowUpFromLine />}
        <strong>{local ? "松开下载到本机" : "松开上传到远程"}</strong><code>{current}</code>
      </div>}
    </section>
  );
}
