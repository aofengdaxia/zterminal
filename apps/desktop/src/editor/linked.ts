import { detect, locateSettings, replacement, type Suggestion } from "./understand.ts";
import type { Bindings, EditorTab } from "./workflow";

export type Change = { id: string; name: string; before: string; after?: string };
export type Reply = { answer: string; edits: (Suggestion | null)[] };

export function collect(tabs: EditorTab[], bindings: Bindings, question: string) {
  if (tabs.length < 2 || tabs.length > 4) throw "editor_related_stale";
  return tabs.map(({ file, location }) => {
    const snapshot = bindings.get(file.id)?.read();
    if (!snapshot || snapshot.busy) throw "editor_related_stale";
    const { text, range } = snapshot;
    // Respect manual selections. Narrow a full document only when the directive is unambiguous.
    const found =
      range.from === 0 && range.to === text.length
        ? locateSettings(detect(file.name, text), text, question)
        : undefined;
    const scope = found ?? range;
    const excerpt = text.slice(scope.from, scope.to);
    if (!excerpt.trim() || excerpt.split("\n").length > 80 || new TextEncoder().encode(excerpt).length > 6144)
      throw "editor_excerpt";
    return { id: file.id, name: location, before: text, scope, excerpt };
  });
}

export function proposals(sources: ReturnType<typeof collect>, reply: Reply): Change[] {
  if (sources.length !== reply.edits.length) throw "editor_reply";
  return sources.map(({ id, name, before, scope }, index) => {
    const edit = reply.edits[index];
    return { id, name, before, after: edit ? replacement(before, scope, edit) : undefined };
  });
}

export function reviewBatch(changes: Change[], bindings: Bindings, apply = false) {
  // Check every participant before dispatching the first change, including read-only context.
  const views = changes.map((change) => {
    const view = bindings.get(change.id);
    const snapshot = view?.read();
    if (!view || !snapshot || snapshot.text !== change.before || snapshot.busy) throw "editor_related_stale";
    return view;
  });
  if (apply)
    changes.forEach(({ after }, i) => {
      if (after !== undefined) views[i].apply(after);
    });
}
