import { spawn } from 'child_process'
import { once } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { removeStaleExtractions } from './portable'

describe.runIf(process.platform === 'win32')('removeStaleExtractions', () => {
  let root = ''
  afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }))

  const extraction = (name: string, files = ['Aditor.exe', 'resources/app.asar']): string => {
    for (const file of files) {
      const target = path.join(root, name, 'app', file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, 'x')
    }
    return path.join(root, name)
  }

  it('removes only idle Aditor extractions', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aditor-portable-'))
    const own = extraction('nsa1.tmp')
    const idle = extraction('nsb2.tmp')
    const halfRemoved = extraction('nsc3.tmp.stale', ['left.dll'])
    const otherInstaller = extraction('nsd4.tmp', ['Other.exe'])
    // The launcher could not delete a still-locked executable after removing other files.
    const partlyRemoved = extraction('nsg7.tmp', ['Aditor.exe'])
    const unrelated = extraction('keep-me')
    const extracting = extraction('nse5.tmp')
    const running = extraction('nsf6.tmp')
    const exe = path.join(running, 'app', 'Aditor.exe')
    fs.copyFileSync(process.execPath, exe)
    const wait = ['-e', "console.log('ready'); setTimeout(() => {}, 30000)"]
    // A launcher holds its working directory; a running app holds its executable.
    const children = [
      spawn(process.execPath, wait, { cwd: path.join(extracting, 'app') }),
      spawn(exe, wait, { cwd: os.tmpdir() })
    ]
    try {
      // Output proves each process has finished loading and holds its locks.
      await Promise.all(children.map((child) => once(child.stdout, 'data')))
      await removeStaleExtractions(path.join(own, 'app', 'Aditor.exe'), fs)
      expect(fs.readdirSync(root).sort()).toEqual(
        [own, otherInstaller, unrelated, extracting, running].map((dir) => path.basename(dir)).sort())
      expect([idle, halfRemoved, partlyRemoved].some((dir) => fs.existsSync(dir))).toBe(false)
    } finally {
      const closed = children.map((child) => once(child, 'close'))
      children.forEach((child) => child.kill())
      await Promise.all(closed)
    }
  })

  it('does nothing outside a portable extraction', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'aditor-portable-'))
    const idle = extraction('nsb2.tmp')
    await removeStaleExtractions(path.join(root, 'Programs', 'Aditor', 'Aditor.exe'), fs)
    expect(fs.existsSync(idle)).toBe(true)
  })
})
