export function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

export function preview(text, limit) {
  if (jsonBytes(text) <= limit) return text;
  const marker = limit >= 32 ? " [truncated] " : "~";
  const half = Math.floor((limit - jsonBytes(marker)) / 2);
  // Only inspect the ends, and keep surrogate pairs intact.
  function edge(chars) {
    let bytes = 0;
    let count = 0;
    for (const char of chars) {
      bytes += jsonBytes(char) - 2;
      if (bytes > half) break;
      count += char.length;
    }
    return count;
  }
  const head = edge(text);
  const tail = edge(Array.from(text.slice(-limit)).reverse());
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}
