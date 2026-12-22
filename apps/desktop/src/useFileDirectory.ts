import { useEffect, useEffectEvent, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { manage, message, type Cursor, type DirectoryEntry } from "./owner";
import { navigated, type Direction, type Trail } from "./fileBrowser";

export type Side = "local" | "remote";
export type Row = DirectoryEntry & { token?: string };
type Listing = {
  path: string;
  entries: Row[];
  truncated: boolean;
  next?: Cursor;
  folder?: string;
  label?: string;
  can_download?: boolean;
};
type Source = { session: string; side: Side } | { target: { host_id: string; revision: string } };
type Navigation = { path: string | null; pages: Cursor[]; move?: Direction | "choose" };
export type LastDirectory = { path: string; home: string };

async function list(source: Source, { path, pages, move }: Navigation) {
  const after = pages.at(-1) ?? null;
  if ("target" in source) {
    const result = await manage({ op: "directory", target: source.target, path, after: after ?? undefined });
    if (result.kind !== "directory") throw result.kind === "error" ? result.code : "directory_unavailable";
    return result;
  }
  const id = source.session;
  return source.side === "remote"
    ? invoke<Listing>("mac_list_files", { id, path, after })
    : invoke<Listing>("mac_local_files", {
        id,
        request: move === "choose" ? { op: "choose" } : { op: "list", path: path ?? "~/", after },
      });
}

// Each pane owns its cursor, history, and navigation failures for its lifetime.
// Hosts, revisions and SFTP sessions are keyed by the parent component.
export function useFileDirectory(source: Source, restore?: { current: LastDirectory | undefined }) {
  const side = "session" in source ? source.side : "remote";
  const [dir, show] = useState<Listing>();
  const [home, setHome] = useState(restore?.current?.home ?? (side === "local" ? "~/" : "/"));
  const [pages, paginate] = useState<Cursor[]>([]);
  const [history, remember] = useState<Trail>({ back: [], forward: [] });
  const [loading, wait] = useState(true);
  const [draft, edit] = useState<string>();
  const [failure, fail] = useState<{ message: string; nav: Navigation }>();
  const serial = useRef(0);
  async function read(path: string | null, cursors: Cursor[] = [], move?: Navigation["move"]) {
    const nav = { path, pages: cursors, move };
    const id = ++serial.current;
    wait(true);
    try {
      const result = await list(source, nav);
      if (id !== serial.current) return;
      const start = path === null && move !== "choose" ? result.path : home;
      fail(undefined);
      edit(undefined);
      setHome(start);
      show(result);
      paginate(cursors);
      remember(navigated(history, dir?.path, result.path, move));
      if (restore) restore.current = { home: start, path: result.path };
    } catch (e) {
      if (id !== serial.current || e === "cancelled") return;
      if (path && dir?.path !== path) edit(path);
      const target = path && dir?.path !== path ? "无法打开 " + path + " · " : "";
      fail({ message: target + message(typeof e === "string" ? e : "directory_unavailable"), nav });
    } finally {
      if (id === serial.current) wait(false);
    }
  }
  const initial = useEffectEvent(() => {
    void read(restore?.current?.path ?? null);
  });
  useEffect(() => {
    const frame = requestAnimationFrame(() => initial());
    return () => {
      cancelAnimationFrame(frame);
      serial.current++;
    };
  }, []);
  function go(direction: Direction) {
    const to = history[direction].at(-1);
    if (to && !loading) void read(to, [], direction);
  }
  const retry = () => {
    if (failure) void read(failure.nav.path, failure.nav.pages, failure.nav.move);
  };
  const refresh = () => read(dir?.path ?? restore?.current?.path ?? null, pages);
  return {
    side,
    dir,
    home,
    pages,
    history,
    loading,
    error: failure?.message,
    draft,
    edit: (value: string) => {
      edit(value);
      if (failure && value !== failure.nav.path) fail(undefined);
    },
    unresolved: !!failure || (draft !== undefined && draft !== dir?.path),
    read,
    go,
    refresh,
    retry,
    clear: () => { fail(undefined); edit(undefined); },
  };
}

export type FolderView = ReturnType<typeof useFileDirectory>;
