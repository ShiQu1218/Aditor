import fs from 'fs'
import path from 'path'

/** Windows denies access to a file that antivirus, the indexer or a sync client has open; such locks usually clear within a moment. */
const LOCK_CODES = ['EPERM', 'EACCES', 'EBUSY']
/** Kept short: the synchronous variant blocks the main process while it waits. */
const SYNC_RETRY_DELAYS_MS = [50, 100, 200]
const RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600]
/** FAT/exFAT, some network filesystems and cross-volume targets cannot hard link. */
const NO_LINK_CODES = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']

const isLockError = (error: unknown): boolean => LOCK_CODES.includes((error as NodeJS.ErrnoException | null)?.code ?? '')

/** Run a file operation again while another process briefly holds the file; any other error is thrown at once. */
export function retryOnLockSync<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation()
    } catch (error) {
      if (attempt >= SYNC_RETRY_DELAYS_MS.length || !isLockError(error)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SYNC_RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Async counterpart of retryOnLockSync; it waits longer because nothing is blocked meanwhile. */
export async function retryOnLock<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length || !isLockError(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
    }
  }
}

/** Whether a read failed because there is no file at the path, as opposed to a file that is unreadable. */
export const isMissingError = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException | null)?.code ?? '')

/**
 * Parsed JSON, or null when the file is missing or corrupt. A file that exists but cannot be read (locked, access denied)
 * throws: treating it as missing would let the caller replace data it never saw.
 */
export function readJsonSync(file: string): unknown | null {
  let raw: string
  try {
    raw = retryOnLockSync(() => fs.readFileSync(file, 'utf-8'))
  } catch (error) {
    if (isMissingError(error)) return null
    throw error
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    console.error('Ignoring corrupt JSON file:', file, error)
    return null
  }
}

/** Remove a leftover temporary file; a killed ffmpeg can hold it for a moment. Failure is logged because the caller's result does not depend on it. */
export async function removeTempFile(file: string): Promise<void> {
  try {
    await retryOnLock(() => fs.promises.rm(file, { force: true }))
  } catch (error) {
    console.error('Failed to remove temporary file:', file, error)
  }
}

/** Replace a file only after its temporary contents have reached disk. */
export function writeFileAtomicSync(file: string, text: string): void {
  // The engine writes the same cache files through `<file>.tmp`, so use another name.
  const tmp = `${file}.app.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, text, 'utf-8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    retryOnLockSync(() => fs.renameSync(tmp, file))
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
}

/** Publish source at target without replacing an existing file: hard link, else exclusive copy. Rejects with EEXIST. */
export async function linkOrCopyExclusive(source: string, target: string): Promise<void> {
  try {
    await fs.promises.link(source, target)
  } catch (error) {
    if (!NO_LINK_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL)
  }
}
