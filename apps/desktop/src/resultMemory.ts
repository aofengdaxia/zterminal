import { useEffect, useState } from "react";
import { questionForExplanation, type Sample } from "./explainOutput.ts";

// Only the filtered fields of a question-linked output explanation. Never
// retain an OutputExcerpt (it can also restore private addresses) or script.
export type Observation = {
  revision: string;
  at: number;
  question: string;
  command?: string;
  output: string;
  sample: Exclude<Sample, "selection">;
  exit_code?: number;
  interpretation?: string;
};

export type Capture = (result: Observation) => (interpretation?: string) => void;
const lifetime = 15 * 60 * 1000;

export function currentResults(items: Observation[], revision?: string, now = Date.now()) {
  return items.filter(item => item.revision === revision && item.at <= now && now - item.at < lifetime);
}

// One instance per live terminal, separate from both shell history and AI turns.
export function useResultMemory() {
  const [items, setItems] = useState<Observation[]>([]);
  const oldest = items[0];
  useEffect(() => {
    if (!oldest) return;
    const timer = window.setTimeout(() => {
      setItems(previous => currentResults(previous, previous[0]?.revision));
    }, Math.max(0, oldest.at + lifetime - Date.now()));
    return () => window.clearTimeout(timer);
  }, [oldest]);

  const capture: Capture = result => {
    // Users can ask again while the read-only explanation is still pending.
    // Keep the evidence immediately. A late response cannot revive removed data.
    setItems(previous => [...currentResults(previous, result.revision, result.at).slice(-2), result]);
    return answer => {
      const interpretation = answer && questionForExplanation("", answer);
      if (answer && !interpretation) return;
      setItems(previous => answer
        ? previous.map(item => item === result ? { ...item, interpretation } : item)
        : previous.filter(item => item !== result));
    };
  };
  return { items, capture, clear: () => setItems([]) };
}
