import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateReading } from '../src/main/services/reading'

function chatResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content } }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}

describe('generateReading', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('converts kanji to hiragana', async () => {
    const result = await generateReading('今日はいい天気ですね。')
    expect(result.reading).toBe('きょうはいいてんきですね。')
  })

  it('converts katakana to hiragana', async () => {
    const result = await generateReading('コーヒーを飲む')
    expect(result.reading).toBe('こーひーをのむ')
  })

  it('normalizes common variant kanji before converting', async () => {
    const result = await generateReading('髙橋さんに会った。')
    expect(result.reading).toBe('たかはしさんにあった。')
  })

  it('does not call the model when local conversion fully succeeds', async () => {
    const fetchMock = vi.fn(async () => chatResponse('きょう'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReading('今日', {
      endpoint: 'https://example.test/v1',
      model: 'hermes-japanese'
    })

    expect(result.reading).toBe('きょう')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('repairs residual kanji in the model reading with the local converter', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => chatResponse('おまえ、なに言ってんの？')))

    const result = await generateReading('㐂何言ってんの？', {
      endpoint: 'https://example.test/v1',
      model: 'hermes-japanese'
    })

    expect(result.reading).toBe('おまえ、なにいってんの？')
  })

  it('falls back to the model for unknown kanji', async () => {
    let calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1
        return chatResponse('き')
      })
    )

    const result = await generateReading('㐂', {
      endpoint: 'https://example.test/v1',
      model: 'hermes-japanese'
    })

    expect(result.reading).toBe('き')
    expect(calls).toBe(1)
  })

  it('rejects empty text', async () => {
    await expect(generateReading('   ')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
}, 30000)
