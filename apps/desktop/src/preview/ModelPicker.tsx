import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Box, Check, ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import { discoverModels, type DemoService, type ModelList } from "./modelDiscovery";

type Props = {
  service?: DemoService;
  model: string;
  change: (id: string) => void;
  error?: string;
  lookup?: () => Promise<ModelList>;
};

// The parent keys this field by service, never by model. A new service cancels the old
// lookup; neither a delayed result nor a refresh can replace text entered by the user.
export function ModelPicker({ service, model, change, error, lookup }: Props) {
  const [result, setResult] = useState<ModelList>();
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [cursor, setCursor] = useState(-1);
  const [above, setAbove] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { modelsUrl, format, keyRef } = service ?? {};
  const loading = !!service && !result;

  const load = useEffectEvent(async (target: DemoService) => lookup ? lookup() : discoverModels(target));
  useEffect(() => {
    if (!modelsUrl || !format || !keyRef || result) return;
    let active = true;
    const timer = setTimeout(async () => {
      const next = await load({ modelsUrl, format, keyRef });
      if (active) setResult(next);
    }, 480);
    return () => { active = false; clearTimeout(timer); };
  }, [modelsUrl, format, keyRef, result]);

  const models = result?.models ?? [];
  const options = filtering
    ? models.filter((id) => id.toLowerCase().includes(model.trim().toLowerCase()))
    : models;
  const expanded = open && options.length > 0;
  useEffect(() => {
    if (expanded && cursor >= 0) menu.current?.children[cursor]?.scrollIntoView({ block: "nearest" });
  }, [cursor, expanded]);

  function show(filter: boolean, index = -1) {
    const input = field.current!;
    const bounds = input.closest(".preferences")!.getBoundingClientRect();
    const box = input.getBoundingClientRect();
    const below = bounds.bottom - box.bottom;
    setAbove(below < 175 && below < box.top - bounds.top);
    setCursor(index);
    setFiltering(filter);
    setOpen(true);
  }
  function pick(id: string) {
    change(id);
    setOpen(false);
    field.current?.focus();
  }

  return (
    <div className="model-field">
      <div className="model-label picker-label">
        <label htmlFor="model-id">
          模型名称 <small>Model ID</small>
        </label>
        <div className="model-list-state">
          <small
            id="list-status"
            title={modelsUrl ? (lookup ? "GET " : "模拟 GET ") + modelsUrl : undefined}
            aria-live="polite"
            className={result?.error ? "warning" : undefined}
          >
            {loading ? (
              <>
                <LoaderCircle className="model-spin" />
                正在获取模型…
              </>
            ) : !service ? (
              "填写地址和密钥后自动获取"
            ) : result?.error ? (
              result.error
            ) : models.length ? (
              "已获取 " + models.length + " 个模型"
            ) : (
              "列表为空，可手动输入"
            )}
          </small>
          <button
            type="button"
            title="刷新模型列表"
            aria-label="刷新模型列表"
            disabled={!service || loading}
            onClick={() => {
              setOpen(false);
              setResult(undefined);
            }}
          >
            <RefreshCw />
          </button>
        </div>
      </div>
      <div
        className="model-control model-picker"
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
        }}
      >
        <Box />
        <input
          id="model-id"
          ref={field}
          value={model}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={expanded ? "discovered-models" : undefined}
          aria-activedescendant={expanded && cursor >= 0 ? "model-option-" + cursor : undefined}
          aria-describedby={error ? "model-error" : "list-status"}
          aria-invalid={!!error}
          autoComplete="off"
          spellCheck={false}
          maxLength={160}
          placeholder="选择或手动输入模型 ID"
          onClick={() => {
            if (!expanded) show(false);
          }}
          onChange={(e) => {
            change(e.target.value);
            show(true);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape" && open) {
              e.stopPropagation();
              e.preventDefault();
              setOpen(false);
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (expanded && cursor >= 0) pick(options[cursor]);
              else setOpen(false);
            } else if (models.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              e.preventDefault();
              const down = e.key === "ArrowDown";
              if (!expanded) show(false, down ? 0 : models.length - 1);
              else
                setCursor(
                  down ? (cursor + 1) % options.length : cursor <= 0 ? options.length - 1 : cursor - 1,
                );
            }
          }}
        />
        {models.length > 0 && (
          <button
            type="button"
            className="picker-toggle"
            aria-label="选择模型"
            aria-expanded={expanded}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              field.current?.focus();
              if (expanded && !filtering) setOpen(false);
              else show(false);
            }}
          >
            <ChevronDown />
          </button>
        )}
        {expanded && (
          <div
            id="discovered-models"
            role="listbox"
            aria-label="可选模型"
            className={"model-options" + (above ? " above" : "")}
            ref={menu}
          >
            {options.map((id, i) => (
              <button
                type="button"
                tabIndex={-1}
                role="option"
                aria-selected={model === id}
                key={id}
                id={"model-option-" + i}
                className={cursor === i ? "highlighted" : ""}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(id)}
              >
                <span>{id}</span>
                {model === id && <Check />}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && (
        <small id="model-error" className="error" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
