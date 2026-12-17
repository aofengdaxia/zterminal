export function DatabaseDivider({
  label,
  vertical = false,
  size,
  resize,
  initial,
  min,
  max,
}: {
  label: string;
  vertical?: boolean;
  size: number;
  resize: (px: number) => void;
  initial: number;
  min: number;
  max: number;
}) {
  const move = (px: number) => resize(Math.max(min, Math.min(max, Math.round(px))));
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      className={"db-divider " + (vertical ? "vertical" : "horizontal")}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      title={label + "，双击还原"}
      onDoubleClick={() => resize(initial)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const parent = e.currentTarget.parentElement!.getBoundingClientRect();
        move(vertical ? e.clientX - parent.left : e.clientY - parent.top);
      }}
      onKeyDown={(e) => {
        if (e.key === (vertical ? "ArrowLeft" : "ArrowUp")) move(size - 16);
        else if (e.key === (vertical ? "ArrowRight" : "ArrowDown")) move(size + 16);
        else if (e.key === "Enter") resize(initial);
        else return;
        e.preventDefault();
      }}
    />
  );
}
