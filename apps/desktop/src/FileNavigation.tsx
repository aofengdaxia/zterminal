import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Home, RefreshCw } from "lucide-react";
import type { KeyboardEvent } from "react";
import { FileAddress } from "./FileAddress";
import { isRoot, resolveAddress } from "./filePaths";
import { headings, nextSort, type Sort } from "./fileBrowser";
import type { FolderView } from "./useFileDirectory";

export function fileShortcut(e: KeyboardEvent<HTMLElement>, folder: FolderView, disabled: boolean) {
  if (
    disabled ||
    e.defaultPrevented ||
    e.nativeEvent.isComposing ||
    (e.target as Element).matches("input,textarea,[contenteditable]")
  )
    return;
  const key = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && key === "l")
    e.currentTarget.querySelector<HTMLInputElement>(".file-address input")?.focus();
  else if (e.altKey && key === "arrowleft") folder.go("back");
  else if (e.altKey && key === "arrowright") folder.go("forward");
  else if (
    (e.altKey && key === "arrowup") ||
    (!e.altKey && !e.metaKey && !e.ctrlKey && key === "backspace")
  ) {
    const path = folder.dir?.path;
    if (path && !isRoot(path)) void folder.read(resolveAddress("..", path, folder.home));
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

export function FileNavigation({ folder, disabled }: { folder: FolderView; disabled: boolean }) {
  const { side, dir, home, history, loading, read, refresh, go } = folder;
  const current = dir?.path ?? home;
  return (
    <>
      <button
        title="后退"
        aria-label="后退"
        aria-keyshortcuts="Alt+ArrowLeft"
        disabled={disabled || !history.back.length}
        onClick={() => go("back")}
      >
        <ChevronLeft />
      </button>
      <button
        title="前进"
        aria-label="前进"
        aria-keyshortcuts="Alt+ArrowRight"
        disabled={disabled || !history.forward.length}
        onClick={() => go("forward")}
      >
        <ChevronRight />
      </button>
      <button
        title="上一级"
        disabled={disabled || isRoot(current)}
        onClick={() => void read(resolveAddress("..", current, home))}
      >
        <ArrowUp />
      </button>
      <button title="起始目录" disabled={disabled} onClick={() => void read(null)}>
        <Home />
      </button>
      <FileAddress
        local={side === "local"}
        draft={folder.draft}
        edit={folder.edit}
        reset={folder.clear}
        current={current}
        home={home}
        disabled={disabled}
        navigate={(path) => void read(path)}
      />
      <button title="刷新目录" disabled={disabled} onClick={() => void refresh()}>
        <RefreshCw className={loading ? "fm-spin" : ""} />
      </button>
    </>
  );
}

export function DirectoryNotice({folder, disabled, reconnect}: {
  folder: FolderView; disabled: boolean; reconnect?: () => void;
}) {
  if (folder.loading || !folder.unresolved) return null;
  const current = folder.dir?.path;
  return <div className="fm-error" role={folder.error ? "alert" : "status"}>
    <span>{folder.error ?? "地址尚未确认，按回车打开目录"} · 已暂停新传输</span>
    {folder.error && <button disabled={disabled} onClick={folder.retry}>重试</button>}
    {folder.error && reconnect && <button disabled={disabled} onClick={reconnect}>重新连接</button>}
    {current && <button disabled={disabled} title={"保留当前目录 " + current} onClick={folder.clear}>
      仍用 {current}
    </button>}
  </div>;
}

export function FilePages({
  folder,
  disabled,
  count,
}: {
  folder: FolderView;
  disabled: boolean;
  count: number;
}) {
  const { dir, pages, read } = folder;
  if (!dir || (!pages.length && !dir.next)) return <span>{count} 项</span>;
  return (
    <>
      <button
        title="上一页"
        aria-label="上一页"
        disabled={disabled || !pages.length}
        onClick={() => void read(dir.path, pages.slice(0, -1))}
      >
        <ChevronLeft />
      </button>
      <span>第 {pages.length + 1} 页</span>
      <button
        title="下一页"
        aria-label="下一页"
        disabled={disabled || !dir.next}
        onClick={() => dir.next && void read(dir.path, [...pages, dir.next])}
      >
        <ChevronRight />
      </button>
    </>
  );
}

export function FileSort({ sort, change }: { sort: Sort; change: (sort: Sort) => void }) {
  return (
    <>
      {(Object.keys(headings) as Sort["key"][]).map((key) => {
        const active = sort.key === key;
        const next = nextSort(sort, key);
        return (
          <button
            key={key}
            className="file-sort"
            aria-label={"按" + headings[key] + "排序"}
            title={"按" + headings[key] + (next.desc ? "降序" : "升序") + "排列本页"}
            aria-pressed={active}
            onClick={() => change(next)}
          >
            {headings[key]}
            {active && (sort.desc ? <ArrowDown /> : <ArrowUp />)}
          </button>
        );
      })}
    </>
  );
}
