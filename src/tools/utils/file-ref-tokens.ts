const BARE_PATH = /^[\p{L}\p{M}\p{N}./_~:\\-]+/u;

/** Quoted paths allow whitespace and punctuation. A doubled quote is literal. */
export function formatFileRef(filePath: string): string {
  return BARE_PATH.exec(filePath)?.[0] === filePath
    ? `@${filePath}`
    : `@"${filePath.replaceAll('"', '""')}"`;
}

export function* fileRefTokens(input: string) {
  const marker = /(?<!\S)@/g;
  for (let match = marker.exec(input); match; match = marker.exec(input)) {
    const start = match.index;
    let end = start + 1;
    const quote = input[end];
    let filePath = "";
    let closed = true;
    if (quote === '"' || quote === "'") {
      closed = false;
      end++;
      while (end < input.length && input[end] !== "\n" && input[end] !== "\r") {
        const ch = input[end++];
        if (ch === quote) {
          if (input[end] !== quote) {
            closed = true;
            break;
          }
          end++;
        }
        filePath += ch;
      }
    } else {
      filePath = BARE_PATH.exec(input.slice(end))?.[0] ?? "";
      end += filePath.length;
    }
    marker.lastIndex = end;
    yield { start, end, filePath, closed };
  }
}

/** Locate the whole reference so Tab can replace a partial or already quoted path. */
export function fileRefAtCursor(input: string, cursor: number) {
  for (const token of fileRefTokens(input)) {
    if (cursor <= token.start) break;
    if (cursor > token.end) continue;
    const quote = input[token.start + 1];
    let query = input.slice(token.start + 1, cursor);
    if (quote === '"' || quote === "'") {
      query = query.slice(1, token.closed && cursor === token.end ? -1 : undefined);
      query = query.replaceAll(quote + quote, quote);
    }
    return { query, start: token.start, end: token.end };
  }
  return null;
}
