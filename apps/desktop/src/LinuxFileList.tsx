import { useEffect, useState } from "react";
import {
  ArrowDownToLine,
  Copy,
  File,
  Folder,
  FolderOpen,
  Link,
  RefreshCw,
  ArrowUpFromLine,
} from "lucide-react";
import { ActionMenu, type MenuPoint, type MenuAction } from "./ActionMenu";
import { FileSort } from "./FileNavigation";
import { eligible, oversized, sorted, formatSize, type Sort } from "./fileBrowser";
import type { FolderView } from "./useFileDirectory";
import type { DirectoryEntry } from "./owner";
import { joinPath } from "./filePaths";

type Props = {
  folder: FolderView;
  rows: DirectoryEntry[];
  disabled: boolean;
  choose: (entry: DirectoryEntry) => void;
  upload: () => void;
};

// The Linux owner service owns write authorization and the download checksum.
// The context menu only launches the existing verified desktop operations.
export function LinuxFileList({ folder, rows, disabled, choose, upload }: Props) {
  const [sort, order] = useState<Sort>({ key: "name", desc: false });
  const [menu, popup] = useState<{ at: MenuPoint; entry?: DirectoryEntry }>();
  const [notice, show] = useState("");
  const { dir, read, refresh, pages, error, loading } = folder;
  const current = dir?.path ?? "/";
  const canRead = (row: DirectoryEntry) => eligible(row) && current !== "/";
  useEffect(() => {
    popup(undefined);
  }, [dir, disabled]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => show(""), 2400);
    return () => clearTimeout(timer);
  }, [notice]);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      show("已复制");
    } catch {
      show("复制失败");
    }
  }
  function items(entry?: DirectoryEntry): MenuAction[] {
    const actions: MenuAction[] = [];
    if (!entry) {
      actions.push(
        { label: "上传文件", icon: ArrowUpFromLine, disabled: current === "/", run: upload },
        { label: "刷新目录", icon: RefreshCw, run: () => void refresh() },
      );
    } else {
      if (entry.kind === "directory")
        actions.push({
          label: "打开目录",
          icon: FolderOpen,
          run: () => void read(joinPath(current, entry.name)),
        });
      if (entry.kind === "file")
        actions.push({
          label: "下载并校验…",
          icon: ArrowDownToLine,
          disabled: !canRead(entry),
          run: () => choose(entry),
        });
      actions.push({ label: "复制名称", icon: Copy, run: () => void copy(entry.name) });
    }
    actions.push({
      label: "复制远程路径",
      icon: Link,
      run: () => void copy(entry ? joinPath(current, entry.name) : current),
    });
    return actions;
  }
  return (
    <div
      className="remote-table"
      key={current + ":" + pages.length}
      onContextMenu={(e) => {
        if (disabled || !dir) return;
        e.preventDefault();
        const row = (e.target as Element).closest<HTMLElement>("[data-index]");
        popup({
          at: { trigger: row ?? e.currentTarget, x: e.clientX, y: e.clientY },
          entry: row ? rows[Number(row.dataset.index)] : undefined,
        });
      }}
    >
      <div className="remote-entry headings">
        <FileSort sort={sort} change={order} />
        <span />
      </div>
      {sorted(rows, sort).map((entry) => {
        const directory = entry.kind === "directory";
        const file = entry.kind === "file";
        const Icon = directory ? Folder : entry.kind === "link" ? Link : File;
        const readable = canRead(entry);
        return (
          <div
            className={"remote-entry" + (menu?.entry === entry ? " selected" : "")}
            key={entry.name}
            data-index={rows.indexOf(entry)}
            onKeyDown={(e) => {
              if (disabled || !(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) return;
              e.preventDefault();
              const { left, bottom } = e.currentTarget.getBoundingClientRect();
              popup({ at: { trigger: e.target as HTMLElement, x: left + 24, y: bottom }, entry });
            }}
          >
            <button
              className="remote-name"
              title={entry.name}
              disabled={!directory || disabled}
              onClick={() => void read(joinPath(current, entry.name))}
            >
              <Icon />
              <span>{entry.name}</span>
            </button>
            <span>
              {file && entry.bytes !== null
                ? formatSize(entry.bytes)
                : entry.kind === "link"
                  ? "软链接"
                  : "—"}
            </span>
            <time>
              {entry.modified === null
                ? "—"
                : new Date(entry.modified * 1000).toLocaleString("zh-CN", { hour12: false })}
            </time>
            {file && (
              <button
                disabled={!readable || disabled}
                title={readable ? "下载 " + entry.name : "仅支持专用目录内不超过 1 GiB 的普通文件"}
                onClick={() => choose(entry)}
              >
                <ArrowDownToLine />
                {oversized(entry) ? "超限" : "下载"}
              </button>
            )}
          </div>
        );
      })}
      {!rows.length && !error && (
        <p>{loading ? "正在读取远程目录…" : dir?.entries.length ? "没有匹配的文件" : "目录为空"}</p>
      )}
      {dir?.truncated && <p>部分名称无法安全显示，或本次读取达到了目录扫描上限。</p>}
      {notice && (
        <span className="remote-copy" role="status">
          {notice}
        </span>
      )}
      {menu && !disabled && (!menu.entry || rows.includes(menu.entry)) && (
        <ActionMenu
          at={menu.at}
          title={menu.entry?.name ?? current}
          actions={items(menu.entry)}
          close={() => popup(undefined)}
        />
      )}
    </div>
  );
}
