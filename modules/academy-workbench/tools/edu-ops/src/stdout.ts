import { writeSync } from 'node:fs';

/**
 * Writes the whole text to a file descriptor before returning (specs/edu-ops/lesson-and-print.md R5). `process.stdout.write`
 * followed by `process.exit` cut piped output at 64 KiB (the pipe buffer): the rest was still queued when the process ended.
 * A non-blocking pipe answers EAGAIN while the reader is behind; the write then waits a few milliseconds and goes on.
 */
export function writeAllSync(fd: number, text: string | Uint8Array, write: typeof writeSync = writeSync): number {
  const buf = typeof text === 'string' ? Buffer.from(text, 'utf8') : Buffer.from(text);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let off = 0;
  let waits = 0;
  while (off < buf.length) {
    try {
      const n = write(fd, buf, off, buf.length - off);
      if (n > 0) {
        off += n;
        waits = 0;
        continue;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK') throw error;
    }
    // About 10 minutes of a reader that takes nothing, then give up.
    if (++waits > 120_000) throw new Error('stdout_write_stalled');
    Atomics.wait(pause, 0, 0, 5);
  }
  return off;
}
