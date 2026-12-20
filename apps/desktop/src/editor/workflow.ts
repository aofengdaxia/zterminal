import type { Tab } from "../preview/layout";
import type { SavedHost } from "../owner";
import type { Selection } from "./understand";

export type EditorTab = Extract<Tab, { kind: "editor" }>;
export type Service = "nginx" | "fpm";
export type Candidate = { ticket: string; name: string; location: string };
export type Binding = {
  read: () => { text: string; range: Selection; busy: boolean };
  apply: (text: string) => void;
};
export type Bindings = Map<string, Binding>;
export type Version = { id: string; at: number; bytes: number };

export function serviceGoal(question: string) {
  return (
    /(?:网站|网页|上传|请求体|nginx|php[- .]?(?:ini|fpm)|反向代理|413)/i.test(question) &&
    /(?:限制|大小|上限|失败|配置|超时|修改|调整|改成|排查|413|打不开)/.test(question)
  );
}
export function sameTarget(left: SavedHost | null, right: SavedHost | null) {
  return left === null ? right === null : !!right && left.id === right.id && left.revision === right.revision;
}
export function wireTarget(host: SavedHost | null) {
  return host ? { host_id: host.id, revision: host.revision } : null;
}

export function nextQuestion(goal: string, code?: number) {
  const result = code === undefined ? "" : "（上次退出码 " + code + "）";
  return (
    "继续排查原问题「" +
    goal +
    "」" +
    result +
    "。根据我刚核对的结论，先判断是否已解决。已解决就简短总结，否则只给下一步最有帮助的只读检查，不重复上一步。涉及修改先解释，等待我确认。"
  );
}
