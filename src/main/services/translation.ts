import { z } from 'zod'
import { AppError } from '@shared/errors'
import type {
  BreakdownItem,
  TextContext,
  TranslationBreakdown,
  TranslationBreakdownResult,
  TranslationResult
} from '@shared/types'
import { chatCompletionsUrl } from '@shared/urls'
import { parseLooseJsonObject } from '@shared/json'

export interface TranslateOptions {
  endpoint: string
  model: string
  apiKey?: string
  text: string
  includeNotes: boolean
  context?: TextContext
  temperature: number
  customInstructions: string
}

export interface BreakdownOptions {
  endpoint: string
  model: string
  apiKey?: string
  text: string
  translation?: string
  context?: TextContext
  temperature: number
  customInstructions: string
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504])
const MAX_ATTEMPTS = 3

const chatResponseSchema = z
  .object({
    choices: z
      .array(
        z.object({
          message: z.object({
            content: z.union([z.string(), z.null()]).optional()
          })
        })
      )
      .min(1)
  })
  .loose()

const translationSchema = z.object({
  translation: z.string().min(1),
  notes: z.string().optional()
})

const breakdownItemSchema = z.object({
  term: z.string().min(1),
  reading: z.string().optional(),
  meaning: z.string().min(1)
})

const breakdownSchema = z.object({
  chunks: z.array(breakdownItemSchema).default([]),
  grammar: z.array(breakdownItemSchema).default([]),
  vocabulary: z.array(breakdownItemSchema).default([]),
  nuance: z.string().default(''),
  translationChoice: z.string().default('')
})

const legacyBreakdownSchema = z.object({
  breakdown: z.string().min(1)
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function systemPrompt(includeNotes: boolean, customInstructions: string): string {
  const notesInstruction = includeNotes
    ? [
        'For "notes", write a compact learner breakdown in plain text using short labelled lines:',
        '- Grammar: the main patterns, conjugations, or particles and what each contributes. Example: "〜しかない = have no choice but to; だろ = assertive confirmation".',
        '- Vocabulary: 1-3 key words with reading and meaning.',
        '- Nuance: register, politeness, or implication that affects how the line should be understood.',
        'Keep notes under about 600 characters. Use an empty string if nothing useful can be added.'
      ].join('\n')
    : 'Set "notes" to an empty string.'

  const userInstructions = customInstructions.trim()
    ? [
        '',
        'Additional translator instructions from the user. Follow these unless they would change the original meaning:',
        customInstructions.trim()
      ].join('\n')
    : ''

  const notesExample = includeNotes
    ? [
        'TARGET: 電車が止まってたんだよ。 -> {"translation":"The train had stopped, you know.","notes":"Grammar: 〜てた = past progressive (had been); んだよ = explanatory emphasis. Vocabulary: 電車 (でんしゃ) = train. Nuance: casual explanation to a friend."}'
      ]
    : []

  return [
    'You are a meticulous Japanese-to-English translator creating Anki study cards for a serious learner.',
    'Produce a faithful, natural English translation that carries the full meaning, tone, and intent of the Japanese.',
    '',
    'Before translating, silently analyze the line in this order:',
    '1. Read TARGET in the flow of PREVIOUS and NEXT. Use the surrounding context to resolve omitted subjects and objects, pronouns, tense/aspect, and who is speaking to whom.',
    '2. Identify the speech level and tone (plain/polite/honorific, casual, blunt, feminine/masculine, joking, sarcastic, hesitant, etc.).',
    '3. Identify the main grammar patterns, conjugations, particles, and set phrases, and what each one contributes to the meaning.',
    '4. Note idioms, contractions, slang, fillers, and cultural implications.',
    "5. Restate the sentence's core proposition in plain English, then render it as natural English.",
    '',
    'Translation rules:',
    '- Translate meaning, intent, and nuance, not word order. Never produce stiff literal calques.',
    '- Make the English self-contained: supply omitted subjects/objects when the context makes them clear, but keep ambiguity when the Japanese is genuinely ambiguous.',
    '- Preserve politeness, formality, attitude, and emotional color. Use contractions for casual speech and complete forms for formal speech.',
    '- Keep names and honorifics unless there is a natural English equivalent.',
    '- Do not add events, explanations, or details that are not present in the Japanese.',
    '- Prefer clear, idiomatic spoken English over subtitle-style compression. A slightly longer line is fine when it preserves the full meaning.',
    '- If a phrase has multiple readings, choose the one best supported by context and mention the alternative in notes when it matters.',
    '- Use PREVIOUS/NEXT only as context. Translate only the TARGET sentence.',
    '',
    'Return ONLY one JSON object with exactly these keys: "translation" (string) and "notes" (string).',
    'Do not use markdown fences or add extra keys.',
    'Never use double quotes inside string values; use single quotes if you need to quote a word or example.',
    notesInstruction,
    '',
    'Examples:',
    'TARGET: しょうがないな。 -> {"translation":"I guess there\'s no helping it.","notes":""}',
    'TARGET: 何してんの？ -> {"translation":"What are you doing?","notes":""}',
    "TARGET: 行くしかないだろ。 -> {\"translation\":\"We've got no choice but to go.\",\"notes\":\"\"}",
    'TARGET: さすがにそれはないわ。 -> {"translation":"That\'s a bit much, don\'t you think?","notes":""}',
    "TARGET: そんなこと言われても困るんだけど。 -> {\"translation\":\"That's easier said than done.\",\"notes\":\"\"}",
    ...notesExample,
    userInstructions
  ].join('\n')
}

function breakdownSystemPrompt(customInstructions: string): string {
  const userInstructions = customInstructions.trim()
    ? [
        '',
        'Additional instructions from the user. Follow them unless they would change the meaning:',
        customInstructions.trim()
      ].join('\n')
    : ''

  const example = JSON.stringify({
    chunks: [
      { term: '行く', reading: 'いく', meaning: 'to go' },
      { term: 'しかない', meaning: 'no choice but' },
      { term: 'だろ', meaning: 'right? (casual, seeking agreement)' }
    ],
    grammar: [
      { term: '〜しかない', meaning: 'the only option; have no choice but to' },
      { term: 'だろ', meaning: 'casual assertive tag seeking agreement' }
    ],
    vocabulary: [{ term: '行く', reading: 'いく', meaning: 'to go' }],
    nuance: 'Blunt, casual, and mildly resigned.',
    translationChoice: '"We\'ve got no choice but to go" keeps the meaning and the spoken tone.'
  })

  return [
    'You are a patient Japanese tutor explaining a sentence to an English-speaking learner.',
    'You are given the TARGET Japanese sentence, its surrounding context, and optionally the CURRENT TRANSLATION.',
    'Explain how the sentence works, then explain why the English translation is phrased that way.',
    '',
    'Return ONLY one JSON object with exactly these keys:',
    '- "chunks": array of {"term": string, "reading": string, "meaning": string}. Split the Japanese into meaningful chunks in order. Include a reading only when helpful.',
    '- "grammar": array of {"term": string, "reading": string, "meaning": string}. Name the main patterns, conjugations, particles, and endings, and explain what each does.',
    '- "vocabulary": array of {"term": string, "reading": string, "meaning": string}. List 2-4 important words with their reading and meaning.',
    '- "nuance": string explaining tone, politeness, implied subject, emotion, or cultural context.',
    '- "translationChoice": string explaining how the chunks combine into the English translation and why that wording fits.',
    'Keep each value short and plain. Do not use markdown, bullet characters, or extra keys inside the JSON.',
    'Include all five keys even when a value is empty. Use empty arrays for chunks, grammar, or vocabulary, and empty strings for nuance or translationChoice.',
    'Never use double quotes inside string values; use single quotes if you need to quote a word or example.',
    'Do not invent grammar that is not in the sentence.',
    '',
    'Example:',
    `TARGET: 行くしかないだろ。 -> ${example}`,
    userInstructions
  ].join('\n')
}

function userContent(text: string, context?: TextContext, translation?: string): string {
  const lines: string[] = []
  if (context?.previous?.trim()) lines.push(`PREVIOUS: ${context.previous.trim()}`)
  lines.push(`TARGET: ${text.trim()}`)
  if (context?.next?.trim()) lines.push(`NEXT: ${context.next.trim()}`)
  if (translation?.trim()) lines.push(`CURRENT TRANSLATION: ${translation.trim()}`)
  return lines.join('\n')
}

function extractContent(payload: unknown): string | undefined {
  const parsed = chatResponseSchema.safeParse(payload)
  if (!parsed.success) return undefined
  const content = parsed.data.choices[0]?.message.content
  if (typeof content !== 'string') return undefined
  return content.trim()
}

function parseTranslationContent(content: string): TranslationResult {
  const candidate = parseLooseJsonObject(content)
  if (candidate !== undefined) {
    const parsed = translationSchema.safeParse(candidate)
    if (parsed.success) {
      return {
        translation: parsed.data.translation.trim(),
        notes: (parsed.data.notes ?? '').trim()
      }
    }
  }

  const withoutFences = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  if (!withoutFences) {
    throw new AppError('TRANSLATION_FAILED', 'The translation service returned an empty response.', {
      retryable: true
    })
  }

  return {
    translation: withoutFences,
    notes: '',
    warning: 'The translation service did not return valid JSON. The raw response was used as the translation.'
  }
}

function formatBreakdownItem(item: BreakdownItem): string {
  const term = item.term.trim()
  const reading = item.reading?.trim()
  const decorated = reading ? `${term} (${reading})` : term
  return `• ${decorated} — ${item.meaning.trim()}`
}

function formatBreakdown(sections: TranslationBreakdown): string {
  const blocks: string[] = []
  const addItems = (title: string, items: BreakdownItem[]): void => {
    if (items.length > 0) blocks.push([title, ...items.map(formatBreakdownItem)].join('\n'))
  }

  addItems('Sentence', sections.chunks)
  addItems('Grammar', sections.grammar)
  addItems('Vocabulary', sections.vocabulary)
  if (sections.nuance.trim()) blocks.push(`Nuance\n${sections.nuance.trim()}`)
  if (sections.translationChoice.trim()) {
    blocks.push(`Translation choice\n${sections.translationChoice.trim()}`)
  }

  return blocks.join('\n\n')
}

function parseBreakdownContent(content: string): TranslationBreakdownResult {
  const candidate = parseLooseJsonObject(content)
  if (candidate !== undefined) {
    const parsed = breakdownSchema.safeParse(candidate)
    if (parsed.success) {
      const sections: TranslationBreakdown = {
        chunks: parsed.data.chunks.filter((item) => item.term.trim() && item.meaning.trim()),
        grammar: parsed.data.grammar.filter((item) => item.term.trim() && item.meaning.trim()),
        vocabulary: parsed.data.vocabulary.filter((item) => item.term.trim() && item.meaning.trim()),
        nuance: parsed.data.nuance.trim(),
        translationChoice: parsed.data.translationChoice.trim()
      }
      const breakdown = formatBreakdown(sections)
      if (breakdown) return { breakdown, sections }
    }

    const legacy = legacyBreakdownSchema.safeParse(candidate)
    if (legacy.success) return { breakdown: legacy.data.breakdown.trim() }
  }

  const withoutFences = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  if (!withoutFences) {
    throw new AppError('TRANSLATION_FAILED', 'The tutor returned an empty breakdown.', {
      retryable: true
    })
  }

  return {
    breakdown: withoutFences,
    warning: 'The tutor did not return valid JSON. The raw response was used as the breakdown.'
  }
}

async function requestChatOnce(
  url: string,
  model: string,
  apiKey: string | undefined,
  messages: { role: 'system' | 'user'; content: string }[],
  temperature: number
): Promise<string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages,
        temperature: Math.min(2, Math.max(0, temperature))
      }),
      signal: AbortSignal.timeout(90_000)
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new AppError('TRANSLATION_FAILED', 'Could not reach the translation service.', {
      detail: message,
      retryable: true
    })
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new AppError('TRANSLATION_FAILED', `Translation failed with HTTP ${response.status}.`, {
      detail: body.slice(0, 800) || response.statusText,
      retryable: RETRYABLE_STATUS.has(response.status)
    })
  }

  let json: unknown
  try {
    json = await response.json()
  } catch (error) {
    throw new AppError('TRANSLATION_FAILED', 'The translation service returned invalid JSON.', {
      detail: error instanceof Error ? error.message : undefined,
      retryable: true
    })
  }

  const content = extractContent(json)
  if (content === undefined) {
    throw new AppError('TRANSLATION_FAILED', 'The translation response did not include message content.', {
      detail: JSON.stringify(json).slice(0, 800),
      retryable: false
    })
  }

  return content
}

async function requestOnce(options: TranslateOptions, url: string): Promise<TranslationResult> {
  if (!options.text.trim()) {
    throw new AppError('INVALID_INPUT', 'Add a Japanese sentence before translating.')
  }

  const content = await requestChatOnce(
    url,
    options.model,
    options.apiKey,
    [
      { role: 'system', content: systemPrompt(options.includeNotes, options.customInstructions) },
      { role: 'user', content: userContent(options.text, options.context) }
    ],
    options.temperature
  )

  return parseTranslationContent(content)
}

async function requestBreakdownOnce(
  options: BreakdownOptions,
  url: string
): Promise<TranslationBreakdownResult> {
  if (!options.text.trim()) {
    throw new AppError('INVALID_INPUT', 'Add a Japanese sentence before asking for a breakdown.')
  }

  const content = await requestChatOnce(
    url,
    options.model,
    options.apiKey,
    [
      { role: 'system', content: breakdownSystemPrompt(options.customInstructions) },
      {
        role: 'user',
        content: userContent(options.text, options.context, options.translation)
      }
    ],
    options.temperature
  )

  return parseBreakdownContent(content)
}

async function withRetries<T>(run: () => Promise<T>, fallbackMessage: string): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      lastError = error
      const retryable = error instanceof AppError && error.retryable
      if (!retryable || attempt === MAX_ATTEMPTS - 1) throw error
      await sleep(800 * 2 ** attempt)
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new AppError('TRANSLATION_FAILED', fallbackMessage)
}

function resolveChatUrl(endpoint: string, action: string): string {
  const url = chatCompletionsUrl(endpoint)
  if (!url) {
    throw new AppError('SETTINGS_MISSING', `Set a translation endpoint in Settings before ${action}.`)
  }
  return url
}

function resolveModel(model: string, action: string): string {
  if (!model.trim()) {
    throw new AppError('SETTINGS_MISSING', `Set a translation model in Settings before ${action}.`)
  }
  return model
}

export async function translateText(options: TranslateOptions): Promise<TranslationResult> {
  const url = resolveChatUrl(options.endpoint, 'translating')
  resolveModel(options.model, 'translating')

  return withRetries(
    () => requestOnce(options, url),
    'Translation failed for an unknown reason.'
  )
}

export async function generateBreakdown(
  options: BreakdownOptions
): Promise<TranslationBreakdownResult> {
  const url = resolveChatUrl(options.endpoint, 'generating a breakdown')
  resolveModel(options.model, 'generating a breakdown')

  return withRetries(
    () => requestBreakdownOnce(options, url),
    'The tutor breakdown failed for an unknown reason.'
  )
}
