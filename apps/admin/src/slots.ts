const surfacePrefixes = [
  ["thank_you_", "Thank-you page"],
  ["order_status_", "Order status page"],
] as const;

const words = (value: string) => value.replaceAll("_", " ");

/** "thank_you_after_details" -> "Thank-you page, after details"; "after_items" -> "After items". */
export function formatSlot(slot: string): string {
  for (const [prefix, label] of surfacePrefixes)
    if (slot.startsWith(prefix) && slot.length > prefix.length)
      return `${label}, ${words(slot.slice(prefix.length))}`;
  const text = words(slot);
  return text.charAt(0).toUpperCase() + text.slice(1);
}
