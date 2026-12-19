import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { SearchAddon, type ISearchResultChangeEvent } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";

const decorations = {
  matchBackground: "#55482b", matchOverviewRuler: "#ffd789",
  activeMatchBackground: "#6846ae", activeMatchBorder: "#c9b8ff", activeMatchColorOverviewRuler: "#c9b8ff",
};

// One search per pane. Nothing is copied to an index, native host or model.
export function TerminalFind({term, close}: {term: Terminal; close: () => void}) {
  const search = useRef<SearchAddon | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, edit] = useState("");
  const [result, set] = useState<ISearchResultChangeEvent>();
  useLayoutEffect(() => {
    const addon = new SearchAddon();
    term.loadAddon(addon);
    search.current = addon;
    const changes = addon.onDidChangeResults(set);
    input.current?.focus();
    return () => {
      changes.dispose();
      addon.clearDecorations();
      addon.dispose();
      search.current = null;
    };
  }, [term]);
  function find(prev: boolean, text = query, incremental = false) {
    const addon = search.current;
    if (!addon) return;
    if (!text) { addon.clearDecorations(); set(undefined); return; }
    const options = { decorations, incremental };
    if (!(prev ? addon.findPrevious(text, options) : addon.findNext(text, options))) {
      set({resultCount: 0, resultIndex: -1});
    }
  }
  return <div className="live-find" role="search" aria-label="搜索终端" onKeyDown={e => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" || e.key === "Enter") {
      e.stopPropagation(); e.preventDefault();
      if (e.key === "Escape") close(); else find(e.shiftKey);
    }
  }}>
    <Search />
    <input ref={input} aria-label="搜索终端内容" placeholder="查找当前终端" value={query} maxLength={256}
      autoComplete="off" spellCheck={false} onChange={e => {edit(e.target.value);find(false,e.target.value,true);}}/>
    <small aria-live="polite">{query && result && (result.resultCount ? (result.resultIndex < 0 ? "多处匹配" :
      (result.resultIndex + 1) + "/" + result.resultCount) : "无匹配")}</small>
    <button title="上一个 (Shift Enter)" onClick={() => find(true)}><ChevronUp /></button>
    <button title="下一个 (Enter)" onClick={() => find(false)}><ChevronDown /></button>
    <button aria-label="关闭搜索" onClick={close}><X /></button>
  </div>;
}
