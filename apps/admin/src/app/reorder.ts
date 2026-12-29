export function moveItem<T>(rows: readonly T[], from: number, to: number) {
  if (!(from in rows) || !(to in rows) || from === to) return rows;
  return rows.toSpliced(from, 1).toSpliced(to, 0, rows[from]!);
}
