import { invoke } from "@tauri-apps/api/core";
import { message } from "./owner";
import { checkModel, type ModelSettings } from "./preview/modelSettings";

type Config = Omit<ModelSettings, "keyRef">;
export type Conclusion = { text: string; at: number; revision: string };
export type Turn = { question: string; answer: string };
type Request =
  | { op: "read" }
  | { op: "credential"; config: Config }
  | { op: "discard"; token: string }
  | { op: "list" | "test" | "save"; config: Config; token?: string; diagnostics?: boolean }
  | { op: "explain"; target: "command" | "output"; sample?: import("./explainOutput").Sample; text: string; revision?: string; question?: string; command?: string; exit_code?: number }
  | { op: "ask"; question: string; history: Turn[]; quote?: Conclusion; results?: import("./resultMemory").Observation[]; revision?: string; context?: string; automatic?: boolean };

type Reply =
  | { kind: "empty"; legacy?: boolean }
  | { kind: "ok" }
  | { kind: "settings"; config: Config; has_key: boolean; diagnostics: boolean; revision: string }
  | { kind: "key"; token: string }
  | { kind: "models"; models: string[] }
  | { kind: "explanation"; text: string; revision?: string }
  | { kind: "answer"; answer: string; revision: string; model: string };

export function configFor(settings: ModelSettings): Config {
  const { modelsUrl } = checkModel(settings);
  if (!modelsUrl) throw "invalid_model";
  return {
    provider: settings.provider, format: settings.format,
    baseUrl: modelsUrl.slice(0, -"/models".length), model: settings.model.trim(),
  };
}

export function modelRequest(request: Request) {
  return invoke<Reply>("mac_model", { request });
}

const errors: Record<string, string> = {
  invalid_model: "请检查模型名称和基础地址。仅本机服务支持 HTTP，远程服务请用 HTTPS。",
  model_missing: "请先在设置中配置模型并保存。",
  model_changed: "模型设置已更新。请清空本次对话，再向新模型提问。",
  model_key_required: "请输入当前服务的 API Key。更换服务地址或格式后需要重新填写。",
  model_network: "无法连接模型服务，请检查地址、网络和 HTTPS 证书。",
  model_timeout: "等待模型服务响应超时，请稍后重试。",
  model_unauthorized: "模型服务拒绝访问，请检查 API Key 和模型权限。",
  model_not_found: "未找到接口或模型，请检查基础地址、接口格式和模型 ID。",
  model_redirect: "服务返回了重定向。为保护密钥，请直接填写最终服务地址。",
  model_limit: "请求受限，请检查服务配额或稍后重试。",
  model_rejected: "模型服务未接受请求，请检查接口格式和模型名称。",
  model_incomplete: "模型没有完整返回内容，已停止生成建议。可以缩小任务范围后重试。",
  model_response: "模型返回的数据为空、过长或格式不符。",
  explanation_blocked: "片段过长或含敏感内容，已阻止发送。请选取较短的非敏感片段。",
  quote_expired: "引用已过期，请重新检查当前状态。",
  results_expired: "上次结果已过期，请移除结果或重新检查。",
  model_question: "请缩短问题后重试。",
};

export function modelError(reason: unknown) {
  if (typeof reason !== "string") return "模型请求未完成，请稍后重试。";
  return Object.hasOwn(errors, reason) ? errors[reason] : message(reason);
}
