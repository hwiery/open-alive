/** The part of xterm's buffer this reads. */
export interface TextBuffer {
  length: number;
  getLine: (y: number) => { isWrapped: boolean; translateToString: (trimRight?: boolean) => string } | undefined;
}

/** Everything the terminal holds, as text: soft-wrapped rows rejoined, trailing blank rows dropped. */
export function bufferText(buffer: TextBuffer): string {
  const lines: string[] = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    // A row that continues below is full; trimming it would eat a space at the seam.
    const text = line.translateToString(!buffer.getLine(y + 1)?.isWrapped);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n').trimEnd();
}
