function stripFences(content: string): string {
  return content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
}

function isClosingQuote(value: string, index: number): boolean {
  let next = index + 1
  while (next < value.length && /\s/.test(value[next])) next += 1
  if (next >= value.length) return true

  const char = value[next]
  if (char === ':' || char === '}' || char === ']') return true
  if (char !== ',') return false

  next += 1
  while (next < value.length && /\s/.test(value[next])) next += 1
  if (next >= value.length) return true

  const afterComma = value[next]
  return afterComma === '"' || afterComma === '{' || afterComma === '[' || afterComma === '}' || afterComma === ']'
}

function repairJson(value: string): string {
  let repaired = ''
  let inString = false
  let escaped = false

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]

    if (!inString) {
      repaired += char
      if (char === '"') inString = true
      continue
    }

    if (escaped) {
      repaired += char
      escaped = false
      continue
    }

    if (char === '\\') {
      repaired += char
      escaped = true
      continue
    }

    if (char === '"') {
      if (isClosingQuote(value, index)) {
        repaired += char
        inString = false
      } else {
        repaired += '\\"'
      }
      continue
    }

    if (char === '\n') {
      repaired += '\\n'
      continue
    }
    if (char === '\r') {
      repaired += '\\r'
      continue
    }
    if (char === '\t') {
      repaired += '\\t'
      continue
    }

    repaired += char
  }

  return repaired.replace(/,\s*([}\]])/g, '$1')
}

function findCandidates(text: string): string[] {
  const candidates: string[] = []
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first < 0 || last <= first) return candidates

  candidates.push(text.slice(first, last + 1))

  for (let start = first; start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false

    for (let index = start; index < text.length; index += 1) {
      const char = text[index]

      if (inString) {
        if (escaped) {
          escaped = false
        } else if (char === '\\') {
          escaped = true
        } else if (char === '"') {
          inString = false
        }
        continue
      }

      if (char === '"') {
        inString = true
      } else if (char === '{') {
        depth += 1
      } else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          const candidate = text.slice(start, index + 1)
          if (!candidates.includes(candidate)) candidates.push(candidate)
          break
        }
      }
    }
  }

  return candidates
}

export function parseLooseJsonObject(content: string): unknown | undefined {
  const text = stripFences(content)
  if (!text) return undefined

  for (const candidate of findCandidates(text)) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // Try the repaired candidate below.
    }

    try {
      const parsed = JSON.parse(repairJson(candidate)) as unknown
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // Try the next candidate.
    }
  }

  return undefined
}
