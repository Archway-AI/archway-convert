import { GripVertical } from "lucide-react";
export function ReorderHandle({
  item,
  index,
  count,
  onMove,
}: {
  item: string;
  index: number;
  count: number;
  onMove: (from: number, to: number) => void;
}) {
  const format = "application/x-convert-" + item;
  return (
    <button
      type="button"
      className="move-handle"
      aria-label={`Move ${item} ${index + 1} with up or down arrow`}
      draggable
      onDragStart={(e) => e.dataTransfer.setData(format, String(index))}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(format)) e.preventDefault();
      }}
      onDrop={(e) => {
        const from = e.dataTransfer.getData(format);
        if (from) {
          e.preventDefault();
          onMove(Number(from), index);
        }
      }}
      onKeyDown={(e) => {
        const to = index + (e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0);
        if (to !== index && to >= 0 && to < count) {
          e.preventDefault();
          onMove(index, to);
        }
      }}
    >
      <GripVertical size={14} />
    </button>
  );
}
