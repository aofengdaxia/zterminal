import { CommandText } from "./CommandText";
import { useState } from "react";
import { Check, Copy, CornerDownLeft, Play, X } from "lucide-react";
import type { Book, Reply } from "./model";
// The latest reply is transient. It never becomes a shell entry.
export function InlineReply({
  reply,
  hostName,
  dismiss,
  insert,
  review,
  openBook,
}: {
  reply: Reply;
  hostName: string;
  dismiss: () => void;
  insert: (value: string) => void;
  review: (cmd: string) => void;
  openBook: (book: Book) => void;
}) {
  const [copied, markCopied] = useState(false);
  const { command, book } = reply;
  return (
    <div className="inline-reply" role="region" aria-label="AI 回复">
      <div className="reply-label">
        <span className="star">✦</span>
        AI 助手
        <small title={reply.modelLabel}>
          模拟 · {hostName}
          {reply.modelLabel && " · " + reply.modelLabel}
        </small>
        <div className="spacer" />
        <button type="button" className="icon-btn" title="收起回复" onClick={dismiss}>
          <X />
        </button>
      </div>
      <p aria-live="polite">{reply.text}</p>
      {command && (
        <div className="proposal">
          <code>
            <CommandText text={command} />
          </code>
          <button
            type="button"
            title="复制建议"
            className="icon-btn"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(command);
                markCopied(true);
                setTimeout(() => markCopied(false), 1600);
              } catch {
                window.prompt("复制命令", command);
              }
            }}
          >
            {copied ? <Check /> : <Copy />}
          </button>
          <div className="spacer" />
          <button type="button" className="fill-action" onClick={() => insert(command)}>
            <CornerDownLeft />
            填入终端
          </button>
          <button type="button" className="run-action" onClick={() => review(command)}>
            <Play />
            模拟执行
          </button>
        </div>
      )}
      {book && (
        <button type="button" className="secondary" onClick={() => openBook(book)}>
          {book.name} · {book.steps.length} 步
        </button>
      )}
    </div>
  );
}
