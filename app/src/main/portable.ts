import path from 'path'
import type fs from 'fs'

/** NSIS names its per-launch folder ns<random>.tmp; `.stale` marks one whose removal did not finish. */
const EXTRACTION = /^ns\w+\.tmp(\.stale)?$/i

/**
 * Each portable launch extracts to %TEMP%\ns*.tmp\app and the launcher removes it on exit. Windows shutdown
 * kills the launcher first, so remove the folders nothing runs from any more.
 * `io` must not treat app.asar as a directory: pass Electron's `original-fs`.
 */
export async function removeStaleExtractions(execPath: string, io: typeof fs): Promise<void> {
  const appDir = path.dirname(execPath)
  const own = path.dirname(appDir)
  if (path.basename(appDir) !== 'app' || !EXTRACTION.test(path.basename(own))) return
  const root = path.dirname(own)
  for (const name of await io.promises.readdir(root).catch(() => [])) {
    let dir = path.join(root, name)
    if (!EXTRACTION.test(name) || dir === own) continue
    try {
      if (!name.endsWith('.stale')) {
        // Other NSIS folders have no app\\<our executable>; a running one refuses write access.
        await (await io.promises.open(path.join(dir, 'app', path.basename(execPath)), 'r+')).close()
        // Renaming fails while a launcher that is still extracting has its working directory inside.
        await io.promises.rename(dir, `${dir}.stale`)
        dir = `${dir}.stale`
      }
      await io.promises.rm(dir, { recursive: true, force: true })
    } catch {
      // In use or not ours; the next launch tries again.
    }
  }
}
