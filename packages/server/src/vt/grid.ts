import { StringDecoder } from "node:string_decoder";
import xtermHeadless from "@xterm/headless";
import type { CellStyle, GridCell, GridRow, ScreenGrid } from "@herdr-lens/protocol";

const { Terminal } = xtermHeadless;

type HeadlessTerminalInstance = InstanceType<typeof Terminal>;

/**
 * Headless VT emulator backed by @xterm/headless.
 * Maintains an exact cols x rows cell grid (text + colors + inverse/bold/dim + cursor).
 */
export class HeadlessVtGrid {
  private term: HeadlessTerminalInstance;
  private _cols: number;
  private _rows: number;
  private cursorVisible = true;
  private escTail = "";
  private utf8Decoder = new StringDecoder("utf8");

  constructor(cols = 200, rows = 120, scrollback = 1000) {
    this._cols = cols;
    this._rows = rows;
    this.term = new Terminal({
      cols,
      rows,
      scrollback,
      allowProposedApi: true,
    });
  }

  get cols(): number {
    return this._cols;
  }

  get rows(): number {
    return this._rows;
  }

  resize(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    if (cols === this._cols && rows === this._rows) return;
    this._cols = cols;
    this._rows = rows;
    this.term.resize(cols, rows);
  }

  /**
   * Write raw VT bytes into the emulator and resolve once xterm has processed the chunk.
   */
  write(chunk: Buffer | string): Promise<void> {
    const text = typeof chunk === "string" ? chunk : this.utf8Decoder.write(chunk);
    if (!text) return Promise.resolve();
    this.trackCursorVisibility(text);
    return new Promise<void>((resolve) => {
      this.term.write(text, resolve);
    });
  }

  /**
   * Track DECTCEM (?25h / ?25l) and soft reset (!p) because @xterm/headless public API
   * does not expose cursor visibility directly.
   */
  private trackCursorVisibility(text: string): void {
    const combined = this.escTail + text;
    // Scan in order for show/hide cursor sequences.
    const re = /\x1b\[\?25([hl])|\x1b\[!p/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(combined)) !== null) {
      if (match[0] === "\x1b[!p") {
        this.cursorVisible = true;
      } else {
        this.cursorVisible = match[1] === "h";
      }
    }
    this.escTail = combined.slice(-8);
  }

  snapshot(): ScreenGrid {
    const buf = this.term.buffer.active;
    const altScreen = buf.type === "alternate";
    const baseY = buf.baseY;
    const lines: GridRow[] = [];

    for (let y = 0; y < this._rows; y++) {
      const line = buf.getLine(baseY + y);
      const cells: GridCell[] = [];
      let rawText = "";
      let hasInverse = false;
      let hasHighlightBg = false;
      let hasBold = false;

      if (line) {
        const reusableCell = line.getCell(0);
        for (let x = 0; x < this._cols; x++) {
          const cell = line.getCell(x, reusableCell);
          if (!cell) continue;
          const width = cell.getWidth();
          if (width === 0) continue; // trailing half of wide char
          const ch = cell.getChars() || " ";
          const inverse = cell.isInverse() !== 0;
          const bold = cell.isBold() !== 0;
          const dim = cell.isDim() !== 0;
          const underline = cell.isUnderline() !== 0;

          const fgMode: CellStyle["fgMode"] = cell.isFgRGB()
            ? "rgb"
            : cell.isFgPalette()
              ? "palette"
              : "default";
          const bgMode: CellStyle["bgMode"] = cell.isBgRGB()
            ? "rgb"
            : cell.isBgPalette()
              ? "palette"
              : "default";
          const fg = cell.getFgColor();
          const bg = cell.getBgColor();

          if (ch.trim().length > 0) {
            if (inverse) hasInverse = true;
            if (bgMode !== "default") hasHighlightBg = true;
            if (bold) hasBold = true;
          }

          rawText += ch;
          cells.push({
            ch,
            width,
            style: { fgMode, fg, bgMode, bg, inverse, bold, dim, underline },
          });
        }
      }

      lines.push({
        y,
        text: rawText.replace(/\s+$/, ""),
        trimmed: rawText.trim(),
        hasInverse,
        hasHighlightBg,
        hasBold,
        cells,
      });
    }

    return {
      cols: this._cols,
      rows: this._rows,
      cursor: {
        x: buf.cursorX,
        y: buf.cursorY,
        visible: this.cursorVisible,
      },
      altScreen,
      lines,
      capturedAtMs: Date.now(),
    };
  }

  dispose(): void {
    this.term.dispose();
  }
}
