import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { transcribeAudio } from '../src/main/services/transcription'

const tempDirs: string[] = []

async function audioFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'kotoba-transcription-'))
  tempDirs.push(directory)
  const filePath = join(directory, 'clip.webm')
  await writeFile(filePath, Buffer.from('test-audio'))
  return filePath
}

function transcriptionResponse(): Response {
  return new Response(
    JSON.stringify({
      text: 'まあ正論ですね',
      language: 'ja',
      duration: 10.14,
      segments: [{ start: 3.824, end: 8.016, text: 'まあ正論ですね' }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}

describe('transcribeAudio', () => {
  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
  })

  it('sends the configured prompt and parses segments', async () => {
    let form: FormData | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        form = init?.body as FormData
        return transcriptionResponse()
      })
    )

    const result = await transcribeAudio({
      endpoint: 'https://example.test/v1/audio/transcriptions',
      model: 'kotoba-whisper',
      language: 'ja',
      prompt: '鬼滅の刃、炭治郎、禰豆子',
      filePath: await audioFile(),
      fileName: 'clip.webm',
      mimeType: 'audio/webm'
    })

    expect(form?.get('prompt')).toBe('鬼滅の刃、炭治郎、禰豆子')
    expect(form?.get('language')).toBe('ja')
    expect(result.text).toBe('まあ正論ですね')
    expect(result.segments[0]).toMatchObject({ startSec: 3.824, endSec: 8.016 })
  })

  it('omits an empty prompt', async () => {
    let form: FormData | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        form = init?.body as FormData
        return transcriptionResponse()
      })
    )

    await transcribeAudio({
      endpoint: 'https://example.test/v1/audio/transcriptions',
      model: 'kotoba-whisper',
      language: 'ja',
      prompt: '   ',
      filePath: await audioFile(),
      fileName: 'clip.webm',
      mimeType: 'audio/webm'
    })

    expect(form?.has('prompt')).toBe(false)
  })
})
