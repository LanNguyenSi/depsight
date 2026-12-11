// Reading the text of an XML tag out of repository or registry content in
// linear time. Shared by the pom.xml manifest reader and the Maven license
// reader, which both replaced a regular expression that backtracks.

const LINE_TERMINATORS = /[\n\r\u2028\u2029]/g;

function isSpace(c: string): boolean {
  return /\s/.test(c);
}

/**
 * The text of the first `<tag>` of `block` that reads as
 * `/<tag>\s*(.*?)\s*<\/tag>/` does (`.` stops at a line terminator): the text up
 * to the first closing tag after the opening tag, without whitespace at either
 * end, when that holds no line terminator; an opening tag whose text holds one
 * is passed over for the next one. Null when there is none. The regex tries
 * every opening tag against the rest of the block and every split of the
 * whitespace around the text, which takes time quadratic and cubic in what the
 * block holds; this reads each character a bounded number of times.
 */
export function readTag(block: string, tag: string): string | null {
  const span = readTagSpan(block, tag);
  return span === null ? null : span.text;
}

/**
 * `readTag` from the offset `from` on, with the offset just past the closing
 * tag the text ended at (where a regex would go on matching).
 */
export function readTagSpan(block: string, tag: string, from = 0): { text: string; end: number } | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  let closeAt = -1; // the closing tag that the opening tags below share
  let textEnd = 0; // the end of the text before closeAt, whitespace not counted
  for (;;) {
    const start = block.indexOf(open, from);
    if (start === -1) return null;
    const contentStart = start + open.length;
    if (closeAt < contentStart) {
      closeAt = block.indexOf(close, contentStart);
      if (closeAt === -1) return null;
      textEnd = closeAt;
      while (textEnd > contentStart && isSpace(block[textEnd - 1])) textEnd--;
    }
    let textStart = contentStart;
    while (textStart < textEnd && isSpace(block[textStart])) textStart++;
    const end = closeAt + close.length;
    if (textStart >= textEnd) return { text: '', end };
    LINE_TERMINATORS.lastIndex = textStart;
    const terminator = LINE_TERMINATORS.exec(block);
    if (terminator === null || terminator.index >= textEnd) return { text: block.slice(textStart, textEnd), end };
    // This text holds a line terminator. Every opening tag before it has the
    // terminator in its text too, except one that is followed by whitespace
    // only up to it; the next candidate is that one or one past the terminator.
    const nearest = block.lastIndexOf(open, terminator.index);
    from = nearest > start ? nearest : terminator.index + 1;
  }
}
