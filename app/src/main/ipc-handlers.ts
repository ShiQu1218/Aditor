import { ipcMain, dialog, BrowserWindow, app, shell, safeStorage } from 'electron'
import fs from 'fs'
import path from 'path'
import { isImportableVideo, isSkippedFolder, Library, normalizePath, SUPPORTED_EXTS, type LibraryEntry } from './library'
import { proxyPath } from './proxy'
import { AnalysisQueue } from './queue'
import { EngineClient } from './engine'
import { detectEncoders } from './export/encoders'
import { createExportService, registerExportHandlers } from './export/export-ipc'
import { hasOpenH264, downloadOpenH264 } from './codecs'
import { loadCacheWithEdits, saveCacheEdits } from './reanalysis'
import { SettingsStore } from './settings'
import { registerSettingsHandlers } from './settings-ipc'
import { WatchManager } from './watch'
import { ProjectStore } from './projects'
import { registerProjectHandlers } from './project-ipc'
import { fileExistsSafe, isSafeLocalDirPath, isSafeLocalVideoPath } from './safe-path'
import { planCacheSave, requireVideoPath, sanitizeRemoveOptions } from './ipc-guards'
import { gameOf, isGameId } from '../shared/games'
import { DEFAULT_SETTINGS } from '../shared/settings'
import { currentE2EConfig } from './e2e'
import { cacheDir, engineCommand, ffmpegExecutable, noticesFile, proxyDir, sceneDir, videosDir } from '../shared/paths'
import { engineMatches, roundMatches, splitMatches, type DetectMatches } from './split-matches'
import { computeHlCount, createHlGuard, createSerialQueue, hlForSavedDoc } from './hl'
import { createThrottle } from '../shared/throttle'
import type { CacheDoc, Clip } from '../shared/types'
import { handleProxyGenerate, handleProxyUsage } from './proxy-ipc'
import { mediaCacheIsCurrent } from './media-cache'
import { catalogFor } from '../renderer/i18n'
import { getActiveLocale, tr } from '../shared/locale'

/** Native dialog text (follows the current interface language). */
const dialogText = (): ReturnType<typeof catalogFor>['i18n']['dialog'] => catalogFor(getActiveLocale()).i18n.dialog

/** Minimum interval between `library:updated` broadcasts. */
export const LIBRARY_UPDATE_INTERVAL_MS = 500

function removeMediaCaches(entry: LibraryEntry): void {
  const proxy = proxyPath(entry.path)
  const files = [proxy, `${proxy}.source`]
  if (entry.thumb) {
    const relative = path.relative(path.resolve(proxyDir()), path.resolve(entry.thumb))
    if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) files.push(entry.thumb)
  }
  for (const file of files) {
    try {
      fs.rmSync(file, { force: true })
    } catch (error) {
      console.error('Failed to remove media cache:', file, error)
    }
  }
}

/** Folders read at the same time: more would keep other file work waiting for Node's few I/O threads. */
const SCAN_CONCURRENCY = 4

/** Videos anywhere below a folder, sorted by path, and how many folders could not be read. */
export async function findVideosInDir(root: string): Promise<{ videos: string[]; unreadable: number }> {
  const videos: string[] = []
  const folders = [root]
  let unreadable = 0
  while (folders.length > 0) {
    await Promise.all(folders.splice(-SCAN_CONCURRENCY).map(async (dir) => {
      let items: fs.Dirent[]
      try {
        items = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch (error) {
        console.warn('[Library] Cannot read folder:', dir, error)
        unreadable++
        return
      }
      for (const item of items) {
        const full = path.join(dir, item.name)
        if (item.isDirectory()) {
          if (!isSkippedFolder(item.name)) folders.push(full)
        } else if (item.isFile() && isImportableVideo(full)) videos.push(full)
      }
    }))
  }
  return { videos: videos.sort(), unreadable }
}

export function registerIpcHandlers(
  library: Library,
  queue: AnalysisQueue,
  getWindows: () => BrowserWindow[],
  engine?: EngineClient,
  settings?: SettingsStore,
  watch?: WatchManager,
  projectStore?: ProjectStore,
  onProjectFlushDone?: (ok: boolean) => void
): { cancelExport: () => Promise<void> } {
  // Read cache-location settings each time so changes take effect without a restart; follows the engine analyze beside rule.
  const cacheBeside = (): boolean => settings?.get().cacheLocation === 'besideVideo'
  // Send library:updated at most every 500 ms (leading and trailing edge, so the final update is always delivered).
  // Include actual queue state (analyzing/queued/progress/start time), so the renderer does not need to fetch all entries again for queue state.
  const sendUpdated = () => {
    const payload = queue.payload()
    for (const win of getWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('library:updated', payload)
      }
    }
  }
  const updatedThrottle = createThrottle(sendUpdated, LIBRARY_UPDATE_INTERVAL_MS)
  const broadcastUpdated = () => updatedThrottle.trigger()
  const requireLibrarySaved = (): void => {
    if (!library.flush()) {
      broadcastUpdated()
      throw new Error(tr('無法儲存媒體庫，變更尚未寫入磁碟。請確認磁碟空間與檔案權限後重試。'))
    }
  }

  queue.on('update', () => {
    broadcastUpdated()
  })
  library.onRecovered = broadcastUpdated

  ipcMain.handle('queue:getState', () => queue.payload())

  ipcMain.handle('library:getLoadNotice', () => library.corruptBackup)

  ipcMain.handle('library:getEntries', () => {
    return library.getEntries()
  })

  const importVideos = (paths: string[]): LibraryEntry[] => {
    const added = library.add(paths)
    requireLibrarySaved()
    for (const entry of added) queue.enqueue(entry.path)
    broadcastUpdated()
    return added
  }

  ipcMain.handle('library:add', (_, paths: string[]) => importVideos(paths))

  ipcMain.handle('library:remove', async (_, videoPath: string, options?: unknown) => {
    const entry = library.get(videoPath)
    const res = await queue.withStoppedAnalysis([videoPath], () => library.remove(videoPath, sanitizeRemoveOptions(options)))
    if (res && entry) removeMediaCaches(entry)
    requireLibrarySaved()
    broadcastUpdated()
    return res
  })

  // Bulk removal for selection mode: one broadcast and one save; invalid arguments are a no-op.
  ipcMain.handle('library:removeMany', async (_, paths: unknown, options?: unknown) => {
    if (!Array.isArray(paths) || !paths.every((p): p is string => typeof p === 'string')) {
      return { removed: [], failed: [] }
    }
    const entries = new Map(library.getEntries().map((entry) => [normalizePath(entry.path), entry]))
    const res = await queue.withStoppedAnalysis(paths, () => library.removeMany(paths, sanitizeRemoveOptions(options)))
    for (const removed of res.removed) {
      const entry = entries.get(normalizePath(removed))
      if (entry) removeMediaCaches(entry)
    }
    requireLibrarySaved()
    broadcastUpdated()
    return res
  })

  /** The user says which game a video shows (after recognition failed, or to correct it); analyze it as that game. */
  ipcMain.handle('library:setGame', (_, videoPath: unknown, game: unknown) => {
    if (typeof videoPath !== 'string' || !isGameId(game) || !library.get(videoPath)) return false
    const changed = library.update(videoPath, { game, status: 'pending', progress: 0, error: undefined, errorCode: undefined })
    requireLibrarySaved()
    queue.enqueue(videoPath)
    if (changed) broadcastUpdated()
    return true
  })

  /**
   * Split an analyzed video holding several matches into one file per match; the parts are imported and force-queued
   * (a part may reuse the path of an earlier split whose library entry and cache are stale), the source is kept.
   * Apex matches come from the engine's scene tracker, VALORANT matches from the cached rounds.
   * One split at a time: each one runs its own engine and ffmpeg outside the analysis queue.
   */
  let activeSplit: { controller: AbortController; done: Promise<unknown> } | null = null
  ipcMain.handle('library:splitMatches', async (_, videoPath: unknown) => {
    const entry = typeof videoPath === 'string' ? library.get(videoPath) : undefined
    if (!entry || entry.status !== 'done' || !isSafeLocalVideoPath(entry.path)) {
      return { ok: false, reason: 'failed' }
    }
    if (activeSplit) return { ok: false, reason: 'busy' }
    const controller = new AbortController()
    const engine = engineCommand(app.isPackaged)
    const detect: DetectMatches = gameOf(entry.game) === 'valorant'
      ? async () => {
        const doc = loadCacheWithEdits(entry.path, cacheDir(), cacheBeside()) as CacheDoc | null
        return roundMatches(doc?.rounds, doc?.events, doc?.video?.duration ?? Infinity)
      }
      : engineMatches(entry.path, engine.command, sceneDir(app.isPackaged))
    const done = splitMatches(entry.path, { detect, env: engine.env, ffmpegPath: ffmpegExecutable(app.isPackaged) }, controller.signal)
    activeSplit = { controller, done }
    try {
      const res = await done
      if (res.ok) {
        library.add(res.files, 'external', gameOf(entry.game))
        for (const file of res.files) queue.enqueue(file, true)
        broadcastUpdated()
      }
      return res
    } finally {
      activeSplit = null
    }
  })

  ipcMain.handle('library:toggleFavorite', (_, videoPath: string) => {
    const res = library.toggleFavorite(videoPath)
    requireLibrarySaved()
    broadcastUpdated()
    return res
  })

  ipcMain.handle('library:selectFiles', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await dialog.showOpenDialog(win || undefined as unknown as BrowserWindow, {
      title: dialogText().selectFilesTitle,
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: dialogText().videoFilter, extensions: [...SUPPORTED_EXTS].map((e) => e.slice(1)) }]
    })
    return res.canceled || res.filePaths.length === 0 ? [] : importVideos(res.filePaths)
  })

  ipcMain.handle('library:selectFolder', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await dialog.showOpenDialog(win || undefined as unknown as BrowserWindow, {
      title: dialogText().selectFolderTitle,
      properties: ['openDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) return { added: [], unreadable: 0 }
    const { videos, unreadable } = await findVideosInDir(res.filePaths[0])
    return { added: videos.length > 0 ? importVideos(videos) : [], unreadable }
  })

  // Paths may come from untrusted project files: accept only regular files with local absolute paths and video extensions (reject UNC/device paths without touching the network).
  ipcMain.handle('library:fileExists', (_, videoPath: unknown) => fileExistsSafe(videoPath))

  // Lazy "N highlights" (spec §7.4): when a card first enters the viewport, analysis is complete, and no count is stored,
  // read the existing cache (no side effects and never triggers analyze; skip when there is no cache), call autoclip with default parameters,
  // and cache the number in library.json. Concurrency is 1 and requests for the same video are deduplicated, avoiding simultaneous engine calls while scrolling.
  const hlQueue = createSerialQueue<number | null>()
  const hlGuard = createHlGuard()
  ipcMain.handle('library:computeHl', (_, videoPath: string) => {
    const key = normalizePath(videoPath)
    const find = () => library.get(videoPath)
    const first = find()
    if (!first || first.status !== 'done' || first.hl !== undefined) return first?.hl ?? null
    if (!engine || hlGuard.isNegative(key)) return null
    return hlQueue.run(key, async () => {
      const entry = find()
      if (!entry || entry.status !== 'done') return null
      if (entry.hl !== undefined) return entry.hl
      if (hlGuard.isNegative(key)) return null
      const startedRev = hlGuard.rev(key)
      let doc: CacheDoc | null
      try {
        doc = loadCacheWithEdits(videoPath, cacheDir(), cacheBeside()) as CacheDoc | null
      } catch (error) {
        console.error('[Library] Failed to read the cache for the highlight count:', error)
        hlGuard.markFailed(key)
        return null
      }
      const params = settings?.get().autoclip ?? DEFAULT_SETTINGS.autoclip
      const count = await computeHlCount((cmd, args) => engine.request<unknown>(cmd, args).promise, doc, params)
      if (count === null) {
        hlGuard.markFailed(key)
        return null
      }
      // Discard this result if a newer cache:save occurred during computation (or the entry is no longer done/has been reanalyzed).
      let changed = false
      const committed = hlGuard.commitIfCurrent(key, startedRev, () => {
        if (find()?.status === 'done') changed = library.update(videoPath, { hl: count })
      })
      if (!committed) return find()?.hl ?? null
      if (changed) broadcastUpdated()
      return count
    })
  })

  if (watch) {
    const watchStatus = (): { dirs: string[]; missing: string[] } => ({ dirs: watch.list(), missing: watch.missing() })

    watch.on('update', () => {
      broadcastUpdated()
    })

    ipcMain.handle('library:getWatchFolders', () => watchStatus())

    ipcMain.handle('library:addWatchFolder', async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const res = await dialog.showOpenDialog(win || (undefined as unknown as BrowserWindow), {
        title: dialogText().addWatchFolderTitle,
        properties: ['openDirectory']
      })
      if (res.canceled || res.filePaths.length === 0) {
        return { ok: false, canceled: true, ...watchStatus() }
      }
      try {
        const persisted = await watch.add(res.filePaths[0])
        broadcastUpdated()
        return persisted ? { ok: true, ...watchStatus() } : { ok: false, error: tr('無法儲存設定，請再試一次。'), ...watchStatus() }
      } catch (err) {
        return { ok: false, error: (err as Error).message, ...watchStatus() }
      }
    })

    ipcMain.handle('library:removeWatchFolder', async (_, dir: unknown) => {
      if (typeof dir !== 'string' || dir.length === 0) {
        return { ok: false, error: 'invalid folder path', ...watchStatus() }
      }
      const persisted = await watch.remove(dir)
      broadcastUpdated()
      return persisted ? { ok: true, ...watchStatus() } : { ok: false, error: tr('無法儲存設定，請再試一次。'), ...watchStatus() }
    })
  }

  if (projectStore) {
    registerProjectHandlers(ipcMain, projectStore, settings, onProjectFlushDone)
  }

  ipcMain.handle('queue:enqueue', (_, videoPath: unknown, force?: unknown) => {
    queue.enqueue(requireVideoPath(videoPath), force === true)
    broadcastUpdated()
  })

  ipcMain.handle('queue:cancel', (_, videoPath: string) => {
    queue.cancel(videoPath)
    broadcastUpdated()
  })

  // Derive the cache file from the video path (no side effects and no analysis); used when Studio loads.
  ipcMain.handle('cache:loadByVideo', async (_, videoPath: string) => loadCacheWithEdits(videoPath, cacheDir(), cacheBeside()))

  // When Studio saves, sync library "N highlights" with the current pending-suggestion count (clear it when post-reanalysis suggestions have not been recomputed, so lazy computation can handle it).
  // Bump the revision so an older computeHl cannot overwrite this newer value.
  // Main derives the destination from the video path (ignores renderer cache_path); the video must be in the library (I1).
  type SavedDoc = { cache_path?: string; video?: { path?: string }; clips?: Clip[]; app?: { suggestionsPending?: boolean } }
  const saveCacheFromRenderer = (doc: SavedDoc): boolean => {
    const plan = planCacheSave(doc, library, cacheDir(), cacheBeside())
    if (!plan) return false
    const ok = saveCacheEdits(plan.doc as CacheDoc, cacheDir(), cacheBeside(), queue.activeCachePath?.(doc.video!.path!))
    const videoPath = doc.video?.path
    if (ok && videoPath) {
      hlGuard.bump(normalizePath(videoPath))
      if (library.update(videoPath, { hl: hlForSavedDoc(plan.doc) })) broadcastUpdated()
    }
    return ok
  }
  ipcMain.handle('cache:save', async (_, doc: SavedDoc) => saveCacheFromRenderer(doc))
  // Used when leaving Studio or closing the window: block until the cache has been written to disk (I4).
  ipcMain.on('cache:saveSync', (event, doc: SavedDoc) => {
    try {
      event.returnValue = saveCacheFromRenderer(doc)
    } catch (err) {
      console.error('[Cache] saveSync failed:', err)
      event.returnValue = false
    }
  })

  ipcMain.handle('proxy:get', async (_, videoPath: unknown) => {
    if (!isSafeLocalVideoPath(videoPath)) return null
    const { proxyPath } = await import('./proxy')
    const p = proxyPath(videoPath)
    return mediaCacheIsCurrent(videoPath, p) ? p : null
  })

  ipcMain.handle('proxy:generate', async (event, videoPath: unknown, durationSec?: unknown) => {
    const { generateProxy } = await import('./proxy')
    // Send progress only to the requesting window.
    return handleProxyGenerate(event.sender, videoPath, durationSec, { generateProxy })
  })

  ipcMain.handle('proxy:usage', async (_, videoPaths: unknown) => {
    const { proxyPath } = await import('./proxy')
    return handleProxyUsage(videoPaths, {
      proxyPath,
      statSize: (file) => {
        try {
          return fs.statSync(file).size
        } catch {
          return null
        }
      }
    })
  })

  ipcMain.handle('proxy:delete', async (_, videoPath: unknown) => {
    if (!isSafeLocalVideoPath(videoPath)) return false
    const { proxyPath } = await import('./proxy')
    const p = proxyPath(videoPath)
    if (fs.existsSync(p)) {
      fs.unlinkSync(p)
      fs.rmSync(p + '.source', { force: true })
      return true
    }
    return false
  })

  // Open the bundled third-party notices with the system's default application (I11).
  ipcMain.handle('app:openLicenses', async () => {
    const file = noticesFile(app.isPackaged)
    if (!fs.existsSync(file)) return false
    return (await shell.openPath(file)) === ''
  })

  ipcMain.handle('export:detectEncoders', async () => {
    return detectEncoders()
  })

  ipcMain.handle('export:openh264Status', async () => {
    return { installed: hasOpenH264() }
  })

  // OpenH264 download: codecs.ts validates the allowlisted URL, size, and hash; send progress only to the requesting window; allow one download at a time.
  let h264Downloading: Promise<string> | null = null
  ipcMain.handle('export:downloadOpenH264', async (event) => {
    if (h264Downloading) throw new Error(tr('OpenH264 正在下載中'))
    h264Downloading = downloadOpenH264({
      onProgress: (ratio) => {
        if (!event.sender.isDestroyed()) event.sender.send('export:openh264Progress', ratio)
      }
    })
    try {
      const dll = await h264Downloading
      // Re-detect proxy encoders after installing OpenH264.
      ;(await import('./proxy')).resetProxyEncoderCache()
      return dll
    } finally {
      h264Downloading = null
    }
  })

  // Open an output folder; accept only existing local absolute directory paths.
  ipcMain.handle('export:openFolder', async (_event, dir: unknown) => {
    if (!isSafeLocalDirPath(dir)) return false
    const st = await fs.promises.stat(dir).catch(() => null)
    if (!st || !st.isDirectory()) return false
    return (await shell.openPath(dir)) === ''
  })

  ipcMain.handle('export:selectOutDir', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await dialog.showOpenDialog(win || (undefined as unknown as BrowserWindow), {
      title: dialogText().selectOutDirTitle,
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
  })

  // Export: start/cancel/diskSpace (validation, single-export enforcement, and cancel-on-window-close are in export-ipc.ts).
  const exportService = createExportService({
    // Set only for E2E (ADITOR_E2E_FAKE_FFMPEG=1); undefined in production to use the default ffmpeg.
    ffmpeg: currentE2EConfig()?.exportFfmpeg ?? undefined,
    probe: engine ? (source) => engine.request('probe', { path: source }).promise : undefined
  })
  registerExportHandlers(ipcMain, exportService)

  if (settings) {
    registerSettingsHandlers(ipcMain, settings, getWindows, safeStorage, () => videosDir(() => app.getPath('videos')))
  }

  // Window close also stops a match split and waits for it to remove its partial files.
  return { cancelExport: async () => {
    const split = activeSplit
    split?.controller.abort()
    await Promise.all([exportService.cancelAndWait(), split?.done])
  } }
}
