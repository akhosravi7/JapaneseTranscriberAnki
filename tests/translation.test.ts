import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateBreakdown, translateText } from '../src/main/services/translation'

interface CapturedBody {
  model: string
  temperature?: number
  messages: { role: string; content: string }[]
}

function chatResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content } }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  )
}

describe('translateText', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends context, custom instructions, and temperature', async () => {
    let captured: CapturedBody | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body)) as CapturedBody
        return chatResponse(JSON.stringify({ translation: 'That is easier said than done.', notes: '' }))
      })
    )

    const result = await translateText({
      endpoint: 'https://example.test/v1',
      model: 'qwen-test',
      text: 'そんなこと言われても困るんだけど。',
      includeNotes: false,
      context: { previous: '本当にごめん。', next: 'まあ、しょうがないか。' },
      temperature: 0.35,
      customInstructions: 'Use natural British English.'
    })

    expect(result.translation).toBe('That is easier said than done.')
    expect(captured?.model).toBe('qwen-test')
    expect(captured?.temperature).toBe(0.35)
    const system = captured?.messages.find((message) => message.role === 'system')?.content ?? ''
    const user = captured?.messages.find((message) => message.role === 'user')?.content ?? ''
    expect(system).toContain('Use natural British English.')
    expect(system).toContain('Japanese-to-English')
    expect(user).toContain('PREVIOUS: 本当にごめん。')
    expect(user).toContain('TARGET: そんなこと言われても困るんだけど。')
    expect(user).toContain('NEXT: まあ、しょうがないか。')
  })

  it('asks for contextual analysis and a grammar breakdown when notes are enabled', async () => {
    let captured: CapturedBody | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body)) as CapturedBody
        return chatResponse(
          JSON.stringify({
            translation: 'The train had stopped, you know.',
            notes: 'Grammar: 〜てた = past progressive. Vocabulary: 電車 = train.'
          })
        )
      })
    )

    const result = await translateText({
      endpoint: 'https://example.test/v1',
      model: 'qwen-test',
      text: '電車が止まってたんだよ。',
      includeNotes: true,
      context: { previous: 'どうしたの？' },
      temperature: 0.2,
      customInstructions: ''
    })

    expect(result.notes).toContain('Grammar:')
    expect(result.notes).toContain('Vocabulary:')
    const system = captured?.messages.find((message) => message.role === 'system')?.content ?? ''
    expect(system).toContain('silently analyze')
    expect(system).toContain('PREVIOUS and NEXT')
    expect(system).toContain('Grammar: the main patterns')
    expect(system).toContain('Nuance:')
  })

  it('uses the raw response with a warning when JSON is malformed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => chatResponse('The train had stopped.')))

    const result = await translateText({
      endpoint: 'https://example.test/v1',
      model: 'qwen-test',
      text: '電車が止まってたんだよ。',
      includeNotes: false,
      temperature: 0.2,
      customInstructions: ''
    })

    expect(result.translation).toBe('The train had stopped.')
    expect(result.warning).toContain('did not return valid JSON')
  })

  it('recovers JSON containing unescaped quotes in string values', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        chatResponse(
          '{\n  "translation": "Don\'t screw with me.",\n  "notes": "Grammar: 〜んじゃねえよ = prohibition meaning "don\'t do X", contraction of 〜のではないよ."\n}'
        )
      )
    )

    const result = await translateText({
      endpoint: 'https://example.test/v1',
      model: 'hermes-japanese',
      text: 'ふざけんじゃねえよ。',
      includeNotes: true,
      temperature: 0.2,
      customInstructions: ''
    })

    expect(result.translation).toBe("Don't screw with me.")
    expect(result.notes).toContain('prohibition meaning "don\'t do X"')
    expect(result.warning).toBeUndefined()
  })
})

describe('generateBreakdown', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the sentence, translation, and context to the tutor prompt', async () => {
    let captured: CapturedBody | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body)) as CapturedBody
        return chatResponse(
          JSON.stringify({
            chunks: [
              { term: '行く', reading: 'いく', meaning: 'to go' },
              { term: 'しかない', meaning: 'no choice but' }
            ],
            grammar: [{ term: '〜しかない', meaning: 'the only option' }],
            vocabulary: [{ term: '行く', reading: 'いく', meaning: 'to go' }],
            nuance: 'Blunt and casual.',
            translationChoice: 'Keeps the spoken tone.'
          })
        )
      })
    )

    const result = await generateBreakdown({
      endpoint: 'https://example.test/v1',
      model: 'qwen-test',
      text: '行くしかないだろ。',
      translation: "We've got no choice but to go.",
      context: { previous: 'どうする？' },
      temperature: 0.2,
      customInstructions: 'Keep explanations concise.'
    })

    expect(result.breakdown).toContain('Grammar\n• 〜しかない — the only option')
    expect(result.breakdown).toContain('• 行く (いく) — to go')
    expect(result.breakdown).toContain('Nuance\nBlunt and casual.')
    expect(result.sections?.grammar[0]?.term).toBe('〜しかない')
    expect(result.warning).toBeUndefined()
    const system = captured?.messages.find((message) => message.role === 'system')?.content ?? ''
    const user = captured?.messages.find((message) => message.role === 'user')?.content ?? ''
    expect(system).toContain('patient Japanese tutor')
    expect(system).toContain('Keep explanations concise.')
    expect(user).toContain('TARGET: 行くしかないだろ。')
    expect(user).toContain("CURRENT TRANSLATION: We've got no choice but to go.")
    expect(user).toContain('PREVIOUS: どうする？')
  })

  it('falls back to the raw response when the tutor JSON is malformed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => chatResponse('Grammar: 〜しかない = only option.')))

    const result = await generateBreakdown({
      endpoint: 'https://example.test/v1',
      model: 'qwen-test',
      text: '行くしかないだろ。',
      temperature: 0.2,
      customInstructions: ''
    })

    expect(result.breakdown).toContain('Grammar:')
    expect(result.warning).toContain('did not return valid JSON')
  })

  it('recovers tutor JSON containing unescaped quotes inside meanings', async () => {
    const content = `{
  "chunks": [
    { "term": "ふざけんじゃねえよ", "reading": "ふざけんじゃねえよ", "meaning": "don't mess around" }
  ],
  "grammar": [
    {
      "term": "〜んじゃねえよ",
      "meaning": "prohibition meaning "don't do X", contraction of 〜のではないよ"
    }
  ],
  "vocabulary": [],
  "nuance": "Aggressive, casual, and confrontational.",
  "translationChoice": "'Don't screw with me' matches the rough tone."
}`
    vi.stubGlobal('fetch', vi.fn(async () => chatResponse(content)))

    const result = await generateBreakdown({
      endpoint: 'https://example.test/v1',
      model: 'hermes-japanese',
      text: 'ふざけんじゃねえよ。',
      temperature: 0.2,
      customInstructions: ''
    })

    expect(result.warning).toBeUndefined()
    expect(result.sections?.grammar[0]?.meaning).toContain('prohibition meaning "don\'t do X"')
    expect(result.breakdown).toContain('Grammar\n• 〜んじゃねえよ — prohibition meaning "don\'t do X"')
  })
})
