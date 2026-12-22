// The list column's header label: the first non-empty group's name, unless a header button already says it
// ("Quick · + Quick", #95); then the column's own name.
export function headLabel(column: string, groups: { label: string; items: unknown[] }[], buttons: (string | undefined)[]): string {
  const first = groups.find((g) => g.items.length)?.label;
  return !first || buttons.includes(first) ? column : first;
}
