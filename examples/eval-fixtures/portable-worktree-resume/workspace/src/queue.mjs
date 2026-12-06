export function parseQueue(text) {
  return text.split(/\r?\n/).filter(Boolean).map((line) => {
    const [id, minutes] = line.split("|");
    return { id, minutes: Number(minutes) };
  });
}
