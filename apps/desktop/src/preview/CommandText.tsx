import { memo } from "react";
import { shellTokens } from "./shellSyntax";

// Keep the text as React children. Neither shell input nor model suggestions are markup.
export const CommandText = memo(function CommandText({ text }: { text: string }) {
  return (
    <span className="shell-code">
      {shellTokens(text).map(({ kind, text }, i) =>
        kind === "plain" ? (
          text
        ) : (
          <span key={i} className={"sh-" + kind}>
            {text}
          </span>
        ),
      )}
    </span>
  );
});
