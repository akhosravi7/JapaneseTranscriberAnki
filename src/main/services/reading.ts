import { AppError } from '@shared/errors'
import type { ReadingResult } from '@shared/types'
import { chatCompletionsUrl } from '@shared/urls'
import Kuroshiro from 'kuroshiro'
import KuromojiAnalyzer from 'kuroshiro-analyzer-kuromoji'

export interface ReadingFallback {
  endpoint?: string
  model?: string
  apiKey?: string
}

let converterPromise: Promise<Kuroshiro> | undefined

const VARIANT_KANJI: Record<string, string> = {
  髙: '高',
  﨑: '崎',
  邉: '辺',
  邊: '辺',
  濵: '浜',
  濱: '浜',
  澤: '沢',
  國: '国',
  廣: '広',
  齋: '斎',
  齊: '斎',
  櫻: '桜',
  藝: '芸',
  縣: '県',
  溪: '渓',
  鷗: '鴎',
  壽: '寿',
  當: '当',
  嶋: '島',
  嶌: '島',
  德: '徳',
  惠: '恵',
  穗: '穂',
  瀨: '瀬',
  豬: '猪',
  增: '増',
  橫: '横',
  內: '内',
  卷: '巻',
  專: '専',
  峯: '峰',
  靑: '青',
  淸: '清',
  眞: '真',
  禮: '礼',
  神: '神',
  飯: '飯',
  福: '福',
  '𠮷': '吉',
  '𠮟': '叱'
}

const VARIANT_PATTERN = new RegExp(Object.keys(VARIANT_KANJI).join('|'), 'gu')

const READING_PROMPT = `You are a Japanese kana converter. Convert the entire TARGET sentence to hiragana.
Rules:
- Output ONLY hiragana, punctuation, numbers, and Latin letters. Never output kanji or katakana.
- Convert every kanji to its context-correct hiragana reading.
- Convert katakana to hiragana too (for example, コーヒー -> こーひー).
- Keep okurigana and punctuation exactly as they appear.
- Do not add spaces, labels, explanations, or markdown.

Examples:
TARGET: コーヒーを飲む -> こーひーをのむ
TARGET: 今日はいい天気ですね。 -> きょうはいいてんきですね。`

function dictionaryPath(): string | undefined {
  try {
    return `${require.resolve('kuromoji').replace(/src(?!.*src).*/, 'dict/')}`
  } catch {
    return undefined
  }
}

async function getConverter(): Promise<Kuroshiro> {
  if (!converterPromise) {
    converterPromise = (async () => {
      const converter = new Kuroshiro()
      const dictPath = dictionaryPath()
      await converter.init(new KuromojiAnalyzer(dictPath ? { dictPath } : undefined))
      return converter
    })().catch((error) => {
      converterPromise = undefined
      throw error
    })
  }
  return converterPromise
}

function toHiraganaText(value: string): string {
  return value.replace(/[\u30a1-\u30f6]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0x60)
  )
}

function hasKanji(value: string): boolean {
  return /[\p{Script=Han}々〆]/u.test(value)
}

function normalizeVariants(value: string): string {
  return value.replace(VARIANT_PATTERN, (char) => VARIANT_KANJI[char] ?? char)
}

async function convertLocally(text: string): Promise<string> {
  const converter = await getConverter()
  const normalized = normalizeVariants(text.trim())
  const converted = await converter.convert(normalized, { to: 'hiragana', mode: 'normal' })
  return toHiraganaText(converted).trim()
}

function cleanReadingResponse(value: string): string {
  let text = value.replace(/```[a-z]*\s*/gi, '').replace(/```/g, '').trim()

  const arrow = Math.max(text.lastIndexOf('->'), text.lastIndexOf('→'))
  if (arrow >= 0) text = text.slice(arrow + (text.startsWith('->', arrow) ? 2 : 1)).trim()

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^(?:hiragana|reading|読み|よみ|target)\s*[:：]\s*/i, '').trim())
    .filter(Boolean)
  const kanaLine = lines.find((line) => /[\u3040-\u30ff]/.test(line)) ?? lines[0] ?? ''

  return kanaLine.replace(/\s+/g, '')
}

interface ChatCompletion {
  choices?: { message?: { content?: unknown } }[]
}

async function requestReading(
  text: string,
  fallback: ReadingFallback
): Promise<string | undefined> {
  const url = fallback.endpoint ? chatCompletionsUrl(fallback.endpoint) : undefined
  const model = fallback.model?.trim()
  if (!url || !model) return undefined

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
  if (fallback.apiKey) headers.Authorization = `Bearer ${fallback.apiKey}`

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: READING_PROMPT },
          { role: 'user', content: `TARGET: ${text.trim()}` }
        ],
        temperature: 0
      }),
      signal: AbortSignal.timeout(20_000)
    })
  } catch {
    return undefined
  }

  if (!response.ok) return undefined

  let payload: ChatCompletion
  try {
    payload = (await response.json()) as ChatCompletion
  } catch {
    return undefined
  }

  const content = payload.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) return undefined

  return cleanReadingResponse(content)
}

export async function generateReading(
  text: string,
  fallback: ReadingFallback = {}
): Promise<ReadingResult> {
  if (!text.trim()) {
    throw new AppError('INVALID_INPUT', 'Add a Japanese sentence before generating a reading.')
  }

  try {
    const localReading = await convertLocally(text)
    if (!hasKanji(localReading)) return { reading: localReading }

    const remoteReading = await requestReading(text, fallback)
    if (remoteReading) {
      const repaired = await convertLocally(remoteReading)
      if (!hasKanji(repaired)) return { reading: repaired }
    }

    return { reading: localReading }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('READING_FAILED', 'Could not generate hiragana for this sentence.', {
      detail: error instanceof Error ? error.message : String(error),
      retryable: false
    })
  }
}
