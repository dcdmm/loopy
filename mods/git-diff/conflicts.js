// Locate complete Git markers without normalizing line endings. Offsets are
// JS string offsets, as used by the native editor. Also handles diff3/zdiff3.
export function conflicts(text) {
  const blocks = [];
  let block = null;
  for (const m of text.matchAll(/^(<{7,}|\|{7,}|={7,}|>{7,})(?: [^\r\n]*)?(?:\r?\n|$)/gm)) {
    const [line, token] = m, after = m.index + line.length;
    if (token[0] === "<") {
      block = { start: m.index, size: token.length, first: after };
    } else if (block && token.length === block.size) {
      if (token[0] === "|" && !block.second) {
        block.ours = text.slice(block.first, m.index);
        block.ancestor = after;
      } else if (token[0] === "=" && !block.second) {
        if (block.ancestor) block.base = text.slice(block.ancestor, m.index);
        else block.ours = text.slice(block.first, m.index);
        block.second = after;
      } else if (token[0] === ">" && block.second) {
        blocks.push({ start: block.start, end: after, ours: block.ours, base: block.base,
          theirs: text.slice(block.second, m.index) });
        block = null;
      }
    }
  }
  return blocks;
}

export const markers = text => /^(?:<{7,}|\|{7,}|>{7,})(?: |$)/m.test(text);
export function resolveBlock(text, block, side) {
  if (!block || !["ours", "theirs", "both"].includes(side)) return text;
  const value = side === "both" ? block.ours + block.theirs : block[side];
  return text.slice(0, block.start) + value + text.slice(block.end);
}
