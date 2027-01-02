export function formatDenyList(list: readonly string[] = []): string {
  return list.join("\n");
}

export function parseDenyList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}
