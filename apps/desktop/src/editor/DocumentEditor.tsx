import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import {
  BookOpenText,
  Check,
  ChevronRight,
  Columns2,
  FileCode2,
  GitCompare,
  History,
  LoaderCircle,
  Monitor,
  PanelRightClose,
  RefreshCw,
  Save,
  Search,
  SendHorizontal,
  Server,
  Settings2,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import type { Bindings, EditorTab, Version } from "./workflow";
import { collect, proposals, reviewBatch, type Change, type Reply } from "./linked";
import { ServicePanel } from "./ServicePanel";
import { useCloseWarning } from "../CloseGuard";
import { localShell, localTerminalSupported, macShortcuts } from "../owner";
import { modelError } from "../liveModel";
import { OpenDocument, problem, request, type DraftFile } from "./client";
import { describe, detect, locateSettings, replacement, type Suggestion } from "./understand";
import { colors, language, theme } from "./language";
import { Preview } from "./Preview";
import { Changes } from "./Changes";
import "./editor.css";
import "./workflow.css";

type Props = {
  tab: EditorTab;
  peers: EditorTab[];
  bindings: Bindings;
  active: boolean;
  visible: boolean;
  panel?: { collapse: () => void; close: () => void };
  dirty: (value: boolean) => void;
  settings: () => void;
};
type Scope = "all" | "line" | "selection";
type Review = {
  title: string;
  body?: string;
  proposal?: string;
  batch?: Change[];
  versions?: Version[];
  selected?: string;
  compare?: boolean;
  reload?: boolean;
  error?: boolean;
  origin?: string;
};
const labels: Record<Scope, string> = { all: "全文", line: "当前行", selection: "选区" };
const phrases = {
  Find: "查找",
  Replace: "替换",
  next: "下一处",
  previous: "上一处",
  all: "全部",
  replace: "替换",
  "replace all": "全部替换",
  "match case": "区分大小写",
  "by word": "全词",
  regexp: "正则",
  close: "关闭",
  "Go to line": "跳转至行",
  go: "跳转",
  "Selection deleted": "选区已删除",
};

export default function DocumentEditor({ tab, bindings, peers, active, visible, dirty, settings, panel }: Props) {
  const { file, target, location } = tab;
  const openFile = useContext(OpenDocument);
  const [inspecting, inspect] = useState(false);
  const [linked, link] = useState<string[]>([]);
  const selected = peers.filter((t) => linked.includes(t.file.id));
  useEffect(() => {
    if (selected.length !== linked.length) link(selected.map((t) => t.file.id));
  }, [peers]);
  const [format] = useState(() => detect(file.name, file.text));
  const visual = format === "Markdown" || format === "HTML";
  const service = !file.demo && (!!target || localShell() !== "PowerShell") && ["Nginx", "CONF", "INI"].includes(format);
  const ai = !file.demo && localTerminalSupported();
  const parent = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const view = useRef<EditorView | null>(null);
  const [text, change] = useState(file.text);
  const [version, baseline] = useState(file);
  const [history, remember] = useState<string>();
  const [busy, wait] = useState("");
  const [review, show] = useState<Review>();
  const [question, write] = useState(tab.question ?? "");
  const [asking, ask] = useState(!!tab.question && ai);
  const [preview, render] = useState(false);
  const [cursor, move] = useState({ line: 1, column: 1, from: 0, to: 0, start: 0, end: 0 });
  const [scope, choose] = useState<Scope>(tab.line && tab.line > 1 ? "line" : "all");
  const [notice, notify] = useState("");
  const modified = text !== version.text;
  const mod = macShortcuts() ? "⌘" : "Ctrl";
  useCloseWarning(
    busy === "正在保存" ? "保存结果尚未确认。" : modified ? "文档有未保存的修改，关闭后会丢失。" : undefined,
  );
  useEffect(() => {
    if (!!tab.dirty !== modified) dirty(modified);
  }, [modified, tab.dirty, dirty]);
  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => notify(""), 4400);
      return () => clearTimeout(timer);
    }
  }, [notice]);
  useLayoutEffect(() => {
    const extensions = [
      basicSetup,
      keymap.of([indentWithTab]),
      EditorState.phrases.of(phrases),
      language(format),
      colors,
      theme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        "aria-label": "文档源码",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          change(update.state.doc.toString());
          notify("");
          show(undefined);
        }
        if (update.docChanged || update.selectionSet) {
          const { from, to, head } = update.state.selection.main;
          const line = update.state.doc.lineAt(head);
          move({ line: line.number, column: head - line.from + 1, start: line.from, end: line.to, from, to });
          if (from !== to) choose("selection");
          else choose((old) => (old === "selection" ? "line" : old));
        }
      }),
    ];
    const editor = new EditorView({ doc: file.text, parent: parent.current!, extensions });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [file, format]);
  useLayoutEffect(() => {
    const editor = view.current!;
    const pos = editor.state.doc.line(Math.max(1, Math.min(tab.line ?? 1, editor.state.doc.lines))).from;
    editor.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    if (tab.line && tab.line > 1) choose("line");
    if (tab.question && ai) {
      write(tab.question);
      ask(true);
    }
  }, [tab.jump, tab.line, tab.question, ai]);
  useLayoutEffect(() => {
    if (visible) view.current?.requestMeasure();
    if (active) {
      if (asking) field.current?.focus();
      else view.current?.focus();
    }
  }, [active, visible, asking]);
  const hasSelection = cursor.from !== cursor.to;
  const range =
    scope === "selection" && hasSelection
      ? cursor
      : scope === "line"
        ? { from: cursor.start, to: cursor.end }
        : { from: 0, to: text.length };
  const excerpt = text.slice(range.from, range.to);
  const tooLarge = useMemo(
    () => excerpt.length > 6144 || new TextEncoder().encode(excerpt).length > 6144 || excerpt.split("\n").length > 80,
    [excerpt],
  );
  const located = useMemo(
    () => (asking && scope === "all" ? locateSettings(format, text, question) : undefined),
    [asking, scope, format, text, question],
  );
  const label = scope === "line" ? "第 " + cursor.line + " 行" : labels[scope];
  const title = target ? target.profile.alias : file.demo ? "离线示例" : "本机";

  useLayoutEffect(() => {
    bindings.set(file.id, {
      read: () => ({ text: view.current!.state.doc.toString(), range, busy: !!busy }),
      apply: (next) => {
        apply(next, false);
        if (question === tab.question) {
          ask(false);
          write("");
        }
      },
    });
    return () => {
      bindings.delete(file.id);
    };
  });
  function applyBatch(batch: Change[]) {
    try {
      reviewBatch(batch, bindings, true);
      show(undefined);
      notify("已应用到草稿，请逐份核对并保存");
    } catch (e) {
      failure(e);
    }
  }
  function apply(next: string, focus = true) {
    const editor = view.current!;
    const prev = editor.state.doc.toString();
    let a = 0,
      b = 0;
    while (a < prev.length && prev[a] === next[a]) a++;
    while (b < prev.length - a && b < next.length - a && prev[prev.length - b - 1] === next[next.length - b - 1]) b++;
    editor.dispatch({
      changes: { from: a, to: prev.length - b, insert: next.slice(a, next.length - b) },
      selection: { anchor: a, head: next.length - b },
      scrollIntoView: true,
    });
    if (focus) editor.focus();
    show(undefined);
  }
  function explain() {
    if (busy) return;
    show({ title: "本机解读 · " + label, body: describe(format, excerpt) });
  }
  function failure(e: unknown) {
    if (e === "cancelled") return;
    show({
      title: "操作未完成",
      error: true,
      body: typeof e === "string" && e.startsWith("model_") && e !== "model_missing" ? modelError(e) : problem(e),
    });
  }
  async function save() {
    if (busy || !modified || review?.batch || review?.proposal !== undefined || review?.reload) return;
    wait("正在保存");
    try {
      if (file.demo) remember(version.text);
      else await request({ op: "save", id: file.id, text });
      baseline({ ...version, text });
      show(undefined);
      notify(file.demo ? "已在内存中保存" : target ? "远程文件已保存并核验" : "已保存并核验");
      if (service && (format === "Nginx" || /^php\.ini$/i.test(file.name))) inspect(true);
    } catch (e) {
      failure(e);
    } finally {
      wait("");
    }
  }
  async function load(previous: boolean, versionId?: string) {
    if (busy) return;
    wait(previous ? "正在读取上一版" : "正在重新载入");
    try {
      if (previous) {
        const versions = file.demo ? [] : await request<Version[]>({ op: "versions", id: file.id });
        const selected = versionId ?? versions[0]?.id;
        const result = file.demo
          ? history
          : (await request<{ text: string }>({ op: "previous", id: file.id, version: selected })).text;
        if (result === undefined) throw "editor_no_backup";
        show({
          title: versions.length > 1 ? "历史版本" : "恢复上一版",
          proposal: result === text ? undefined : result,
          origin: text,
          versions,
          selected,
          body: result === text ? "与当前内容相同。" : "核对差异后可恢复到草稿，保存后才会写回。",
        });
      } else {
        const result = file.demo ? version : await request<DraftFile>({ op: "reload", id: file.id });
        baseline(result);
        if (view.current?.state.doc.toString() === text) apply(result.text);
        else show({ title: "已读取最新版本", body: "读取期间有新编辑，已保留草稿，请查看差异。", compare: true });
        notify("已重新载入");
      }
    } catch (e) {
      failure(e);
    } finally {
      wait("");
    }
  }
  async function submit() {
    if (!ai || busy || !question.trim() || (tooLarge && !selected.length) || !excerpt.trim()) return;
    wait("正在解读");
    show(undefined);
    try {
      if (selected.length) {
        const sources = collect([tab, ...selected], bindings, question);
        const reply = await request<Reply>({
          op: "linked",
          question: question.trim(),
          parts: sources.map(({ id, excerpt }) => ({ id, excerpt })),
        });
        if (!view.current) return;
        const batch = proposals(sources, reply);
        if (view.current.state.doc.toString() !== text) throw "editor_related_stale";
        reviewBatch(batch.slice(1), bindings);
        const changes = batch.filter((item) => item.after !== undefined);
        show({
          title: changes.length ? "关联修改 · " + changes.length + " 份草稿" : "关联解读",
          body: reply.answer,
          batch: changes.length ? batch : undefined,
        });
        ask(false);
        link([]);
        write("");
        return;
      }
      const result = await request<Suggestion>({
        op: "ask",
        id: file.id,
        question: question.trim(),
        excerpt,
        edit: true,
      });
      if (!view.current) return;
      if (view.current.state.doc.toString() !== text)
        return show({ title: "草稿已改变", body: "已丢弃过期回复，请重新提问。" });
      const proposal = replacement(text, range, result);
      show({
        title: (proposal !== undefined ? "修改建议" : "AI 解读") + " · " + label,
        body: result.answer,
        proposal,
        origin: text,
      });
      ask(false);
      write("");
    } catch (e) {
      failure(e);
    } finally {
      wait("");
    }
  }
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || busy) return;
      if (e.key === "Escape" && (review || asking)) {
        e.preventDefault();
        if (review) show(undefined);
        else ask(false);
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "s") {
        e.preventDefault();
        if (!e.repeat) void save();
      }
      if (k === "i" && ai) {
        e.preventDefault();
        if (!e.repeat) ask(!asking);
      }
      if (k === "f") {
        e.preventDefault();
        openSearchPanel(view.current!);
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  const proposal = review?.proposal;
  return (
    <div className="doc-editor">
      <header className="doc-tools">
        <div className="doc-place" title={title + " · " + location}>
          {target ? <Server /> : <Monitor />}
          <span>{title}</span>
          <ChevronRight />
          <strong>{location}</strong>
          {modified && <i aria-label="未保存" />}
        </div>
        <div className="doc-buttons">
          <button
            title={"查找与替换 (" + mod + " F)"}
            aria-label="查找与替换"
            onClick={() => openSearchPanel(view.current!)}
          >
            <Search />
          </button>
          {visual && (
            <button title="切换排版预览" aria-label="预览" aria-pressed={preview} onClick={() => render(!preview)}>
              <Columns2 />
              <span>预览</span>
            </button>
          )}
          <button
            title="重新载入文件"
            disabled={!!busy}
            onClick={() =>
              modified
                ? show({ title: "放弃草稿并重新载入？", body: "重新载入会替换当前编辑内容。", reload: true })
                : void load(false)
            }
          >
            <RefreshCw />
          </button>
          {service && (
            <button
              title="检查与重载"
              aria-label="检查与重载"
              aria-pressed={inspecting && !review}
              disabled={!!busy}
              onClick={() => {
                show(undefined);
                inspect(!!review || !inspecting);
              }}
            >
              <ShieldCheck />
              <span>检查</span>
            </button>
          )}
          <button title="恢复上一版" disabled={!!busy} onClick={() => void load(true)}>
            <History />
          </button>
          <button
            title="对比上次保存"
            disabled={!!busy || !modified}
            aria-pressed={!!review?.compare}
            onClick={() => show(review?.compare ? undefined : { title: "未保存的修改", compare: true })}
          >
            <GitCompare />
          </button>
          <button
            className="doc-save"
            aria-label="保存"
            title={"保存 (" + mod + " S)"}
            disabled={!!busy || !modified || !!review?.batch || proposal !== undefined || review?.reload}
            onClick={() => void save()}
          >
            <Save />
            <span>保存</span>
          </button>
          {panel && <>
            <button className="doc-collapse" title="折叠编辑器并保留草稿" aria-label="折叠右侧编辑器" onClick={panel.collapse}>
              <PanelRightClose />
            </button>
            <button title="关闭当前文档" aria-label="关闭右侧编辑器" onClick={panel.close}><X /></button>
          </>}
        </div>
      </header>
      <div className={"doc-work" + (preview ? " previewing" : "")}>
        <div ref={parent} inert={busy === "正在核对服务"} className="doc-source" />
        {preview && <Preview markdown={format === "Markdown"} text={text} />}
      </div>
      {service && inspecting && !review && (
        <ServicePanel
          id={file.id}
          title={title}
          initial={format === "INI" ? "fpm" : "nginx"}
          dirty={modified}
          peersDirty={peers.some((t) => t.dirty && /\.(conf|ini|config)$/i.test(t.file.name))}
          close={() => inspect(false)}
          restore={() => {
            inspect(false);
            void load(true);
          }}
          lock={(value) => wait(value ? "正在核对服务" : "")}
          locate={() => openFile({ op: "locate", host: target }, { question })}
        />
      )}
      {review && (
        <section
          className={"doc-review" + (review.error ? " issue" : review.batch ? " linked" : "")}
          aria-label={review.title}
        >
          <header>
            <strong>{review.title}</strong>
            {!!review.versions?.length && (
              <select
                disabled={!!busy}
                aria-label="历史版本"
                value={review.selected}
                onChange={(event) => void load(true, event.target.value)}
              >
                {review.versions.map((v, i) => (
                  <option key={v.id} value={v.id}>
                    {i + 1} · {v.at ? new Date(v.at).toLocaleString() : "早期备份"} · {v.bytes} B
                  </option>
                ))}
              </select>
            )}
            {review.batch && (
              <button className="doc-apply" disabled={!!busy} onClick={() => applyBatch(review.batch!)}>
                <Check />
                全部应用到草稿
              </button>
            )}
            {review.error && ai && (
              <button title="模型设置" onClick={settings}>
                <Settings2 />
              </button>
            )}
            {review.reload && (
              <button className="doc-apply" disabled={!!busy} onClick={() => void load(false)}>
                放弃并重新载入
              </button>
            )}
            {proposal !== undefined && (
              <button
                className="doc-apply"
                disabled={!!busy || review.origin !== text}
                onClick={() => apply(proposal)}
              >
                <Check />
                应用到草稿
              </button>
            )}
            <button aria-label="关闭解读与对比" onClick={() => show(undefined)}>
              {proposal !== undefined || review.reload ? "取消" : <X />}
            </button>
          </header>
          <div className="doc-review-body">
            {review.body && <p role={review.error ? "alert" : "status"}>{review.body}</p>}
            {review.batch && (
              <>
                <small>只更新草稿，需逐份确认保存。任一关联文档变化后需重新提问。</small>
                {review.batch.map((item) => (
                  <section className="doc-change" key={item.id}>
                    <strong>
                      {item.name}
                      {item.after === undefined ? " · 无改动" : ""}
                    </strong>
                    {item.after !== undefined && <Changes before={item.before} after={item.after} />}
                  </section>
                ))}
              </>
            )}
            {(proposal !== undefined || review.compare) && (
              <Changes before={proposal === undefined ? version.text : text} after={proposal ?? text} />
            )}
          </div>
        </section>
      )}
      <div className="doc-actions">
        <select aria-label="解读范围" value={scope} onChange={(e) => choose(e.target.value as Scope)}>
          {(["all", "line", "selection"] as const).map((s) => (
            <option key={s} disabled={s === "selection" && !hasSelection} value={s}>
              {labels[s]}
            </option>
          ))}
        </select>
        <button className="doc-read" title="在本机解读，不发送给模型" disabled={!!busy} onClick={explain}>
          <BookOpenText />
          解读
        </button>
        {ai && (
          <button
            className="doc-ask"
            title="向模型提问或描述要做的修改 (⌘ I)"
            aria-label="AI 问答与修改"
            aria-pressed={asking}
            disabled={!!busy}
            onClick={() => ask(!asking)}
          >
            <Sparkles />
            AI <span>问答与修改</span>
          </button>
        )}
        <small role="status">
          {busy ? (
            <>
              <LoaderCircle className="doc-spin" />
              {busy}…
            </>
          ) : (
            notice ||
            (file.demo
              ? "示例仅存在内存中"
              : modified
                ? "有未保存的修改"
                : hasSelection
                  ? "已选择 " + (cursor.to - cursor.from) + " 字符"
                  : "选中文字可单独解读")
          )}
        </small>
        <span className="doc-coords">
          {cursor.line} 行 {cursor.column} 列
        </span>
        <span className="doc-encoding">UTF-8 · {version.crlf ? "CRLF" : "LF"}</span>
        <span className="doc-format">
          <FileCode2 />
          {format}
        </span>
      </div>
      {asking && (
        <form
          className="doc-prompt"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div>
            <Sparkles />
            <input
              ref={field}
              value={question}
              aria-label="文档问题或修改要求"
              disabled={!!busy}
              placeholder={
                visual ? "解释这段内容，或告诉我要改成什么样…" : "例如，解释这项限制，或把上传上限改成 50M…"
              }
              onChange={(e) => write(e.target.value)}
            />
            <button
              type="submit"
              aria-label="发送文档问题"
              disabled={!!busy || !question.trim() || !excerpt.trim() || (tooLarge && !selected.length)}
            >
              <SendHorizontal />
            </button>
            <button type="button" title="关闭提问" onClick={() => ask(false)}>
              <X />
            </button>
          </div>
          {peers.length > 0 && (
            <section className="doc-associate" aria-label="关联文档">
              <span>关联</span>
              {peers.map((t) => {
                const checked = linked.includes(t.file.id);
                return (
                  <label key={t.id} title={t.location}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!!busy || (!checked && selected.length >= 3)}
                      onChange={() =>
                        link(checked ? linked.filter((id) => id !== t.file.id) : [...linked, t.file.id])
                      }
                    />
                    {t.file.name}
                    {t.dirty ? " *" : ""}
                  </label>
                );
              })}
            </section>
          )}
          {located && !selected.length && (
            <button
              className="doc-locate"
              type="button"
              onClick={() => {
                view.current?.dispatch({
                  selection: { anchor: located.from, head: located.to },
                  effects: EditorView.scrollIntoView(located.from, { y: "center" }),
                });
                field.current?.focus();
              }}
            >
              选中相关配置 · 第 {located.firstLine}
              {located.lastLine !== located.firstLine ? "–" + located.lastLine : ""} 行
            </button>
          )}
          <small>
            {selected.length
              ? "同一主机，共 " +
                (selected.length + 1) +
                " 份。使用各自选区或当前范围，全文优先定位相关设置。合计最多 80 行、6 KiB，发送前可核对。"
              : tooLarge
                ? "范围过大，请选择最多 80 行、6 KiB 的片段。"
                : label + " · " + excerpt.length + " 字符，发送前将在本机确认。修改需核对并手动保存。"}
          </small>
        </form>
      )}
    </div>
  );
}
