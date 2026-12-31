const byteLimit = 4 * 1024 * 1024
const blockSize = 16 * 1024
const hiddenFlushMs = 200

/** Keep foreground writes immediate (including keyboard echo). While the
 * parser is busy or offscreen, pack small IPC packets into a single bounded
 * block. No second output queue, text decoding or callback per byte. */
export class TerminalOutput {
  private staged?: Uint8Array
  private length = 0
  private disposed = false
  private pending = 0
  private background = false
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly write: (bytes: Uint8Array, parsed: () => void) => void) {}

  get pendingBytes() { return this.pending }

  setBackground(value: boolean) {
    if (this.disposed || this.background === value) return
    this.background = value
    if (!value) this.flush()
    else if (this.length) this.schedule()
  }

  // xterm can redraw selections on every scrollback trim, even outside
  // the viewport. Bound the delay from the first packet, not the latest.
  private schedule() {
    if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), hiddenFlushMs)
  }

  accept(bytes: Uint8Array) {
    if (this.disposed || this.pending + bytes.length > byteLimit) return false
    if (!bytes.length) return true
    const idle = !this.pending
    this.pending += bytes.length
    if (this.length + bytes.length > blockSize) this.flush()
    if (idle && !this.background || bytes.length >= blockSize) {
      for (let start = 0; start < bytes.length; start += blockSize) {
        this.send(bytes.length <= blockSize ? bytes : bytes.subarray(start, start + blockSize))
      }
    } else if (!this.staged) {
      // Keep a single waiting packet zero-copy. Allocate a block only when
      // another packet actually arrives before the preceding write returns.
      this.staged = bytes
      this.length = bytes.length
    } else {
      if (this.staged.length < blockSize) {
        const block = new Uint8Array(blockSize)
        block.set(this.staged)
        this.staged = block
      }
      this.staged.set(bytes, this.length)
      this.length += bytes.length
    }
    if (this.background && this.length) this.schedule()
    return true
  }

  private send(bytes: Uint8Array) {
    const size = bytes.length
    this.write(bytes, () => {
      if (this.disposed) return
      this.pending -= size
      if (!this.background && this.pending === this.length) this.flush()
    })
  }

  private flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.staged) return
    const block = this.staged.subarray(0, this.length)
    this.staged = undefined
    this.length = 0
    this.send(block)
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.timer = undefined
    this.staged = undefined
    this.pending = this.length = 0
  }
}
