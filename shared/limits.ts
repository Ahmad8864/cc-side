// Mods refuses a whole drawing when its serialized tree is larger.
export const treeLimit = 100000
// The longest message the side takes, in UTF-16 code units as the editor counts them.
export const messageLimit = 50000

/** Keeps the start of text, saying how much was left out. */
export function clip(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n… ${text.length - limit} more characters`
}
