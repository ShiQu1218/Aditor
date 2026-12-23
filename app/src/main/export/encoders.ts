import { execFile, spawn } from 'child_process'
import path from 'path'
import { codecsDir } from '../../shared/paths'
import { orderEncoders } from '../../shared/encoders'
import { hasOpenH264 } from '../codecs'
import { killTree } from './killTree'
import { FALLBACK_SPEC, videoEncodeArgs } from './encodeQuality'

export function parseEncoderList(stdout: string): string[] {
  const result: string[] = []
  const lines = stdout.split('\n')
  for (const line of lines) {
    // Look for video encoder lines: V..... <name> ...
    const match = line.match(/^\s*V\S*\s+([a-zA-Z0-9_-]+)/)
    if (match) {
      result.push(match[1])
    }
  }
  return result
}

/**
 * NVENC/AMF/QSV have minimum frame dimensions (about 145x49 for NVENC); use a 256x256 test frame to avoid false hardware-unavailable results.
 * Test with the same rate-control arguments as precise export, so a driver that rejects them is not offered.
 */
export function encoderTestArgs(encoder: string): string[] {
  return ['-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', ...videoEncodeArgs(encoder, FALLBACK_SPEC), '-f', 'null', '-']
}

const ENCODER_TEST_TIMEOUT_MS = 10_000

/** Encode a short test frame; if the driver hangs, treat it as unavailable and terminate the process after the timeout (10 seconds by default). */
export function testEncoder(
  ffmpegBin: string,
  encoder: string,
  extraEnv?: Record<string, string>,
  opts: { timeoutMs?: number; prefixArgs?: string[]; args?: string[] } = {}
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const proc = spawn(ffmpegBin, [...(opts.prefixArgs ?? []), ...(opts.args ?? encoderTestArgs(encoder))], {
      env: { ...process.env, ...extraEnv },
      stdio: 'ignore',
      windowsHide: true
    })
    const timer = setTimeout(() => {
      void killTree(proc).then(() => finish(false))
    }, opts.timeoutMs ?? ENCODER_TEST_TIMEOUT_MS)
    proc.on('close', (code) => finish(code === 0))
    proc.on('error', () => finish(false))
  })
}

export async function detectEncoders(ffmpegBin = process.env.ADITOR_FFMPEG || 'ffmpeg'): Promise<string[]> {
  const listed = await new Promise<string[]>((resolve) => {
    execFile(ffmpegBin, ['-encoders'], { windowsHide: true, timeout: ENCODER_TEST_TIMEOUT_MS }, (_error, stdout) => resolve(parseEncoderList(stdout)))
  })

  const working: string[] = []
  for (const encoder of orderEncoders(listed)) {
    const extraEnv = encoder === 'libopenh264' && hasOpenH264()
      ? { PATH: `${codecsDir()}${path.delimiter}${process.env.PATH || ''}` } : undefined
    if (await testEncoder(ffmpegBin, encoder, extraEnv)) working.push(encoder)
  }
  return working
}
