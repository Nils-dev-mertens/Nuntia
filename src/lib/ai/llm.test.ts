import { describe, expect, test } from 'bun:test'

import type { DecisionInput } from '#/lib/conversation/index.ts'

import { LlmContextUpdater } from './context.ts'
import { DEFAULT_LLM_MODELS, LLM_PROVIDERS, sanitizeTopic } from './llm.ts'
import type { FetchLike } from './http.ts'

const INPUT: DecisionInput = {
  subject: 'Re: Project launch',
  messages: [],
  ownerEmail: 'me@example.com',
  goal: null,
  decidedAt: null,
}

function json(status: number, body: unknown) {
  return { status, text: async () => JSON.stringify(body) }
}

describe('LlmContextUpdater', () => {
  test('reads an Anthropic response and sanitizes the label', async () => {
    const fetchImpl: FetchLike = async (url, init) => {
      expect(url).toContain('api.anthropic.com')
      expect(init.headers['x-api-key']).toBe('k')
      return json(200, {
        content: [{ type: 'text', text: '"Launch schedule."' }],
      })
    }

    const generator = new LlmContextUpdater({
      provider: 'anthropic',
      apiKey: 'k',
      model: 'm',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBe('Launch schedule')
    expect(generator.name).toBe('llm:anthropic')
  })

  test('reads an OpenAI response and sends a parameter set current models accept', async () => {
    let body: Record<string, unknown> = {}
    const fetchImpl: FetchLike = async (url, init) => {
      expect(url).toContain('api.openai.com')
      body = JSON.parse(init.body) as Record<string, unknown>
      return json(200, {
        choices: [{ message: { content: 'Launch schedule' } }],
      })
    }

    const generator = new LlmContextUpdater({
      provider: 'openai',
      apiKey: 'k',
      model: 'gpt-4.1-mini',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBe('Launch schedule')
    // `max_tokens` is rejected by the reasoning models; the current name is
    // `max_completion_tokens`.
    expect(body.max_completion_tokens).toBe(64)
    expect(body.max_tokens).toBeUndefined()
    expect(body.temperature).toBe(0.2)
  })

  test('gives a reasoning model room to think and omits temperature', async () => {
    let body: Record<string, unknown> = {}
    const fetchImpl: FetchLike = async (_url, init) => {
      body = JSON.parse(init.body) as Record<string, unknown>
      return json(200, {
        choices: [{ message: { content: 'Launch schedule' } }],
      })
    }

    const generator = new LlmContextUpdater({
      provider: 'openai',
      apiKey: 'k',
      model: 'gpt-5-mini',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBe('Launch schedule')
    // `max_completion_tokens` also pays for hidden reasoning, so a label-sized
    // budget is spent before the model writes a word and the call 400s.
    expect(body.max_completion_tokens).toBe(4096)
    expect(body.temperature).toBeUndefined()
  })

  test('gives an o-series model the same reasoning budget', async () => {
    let body: Record<string, unknown> = {}
    const fetchImpl: FetchLike = async (_url, init) => {
      body = JSON.parse(init.body) as Record<string, unknown>
      return json(200, {
        choices: [{ message: { content: 'Launch schedule' } }],
      })
    }

    const generator = new LlmContextUpdater({
      provider: 'openai',
      apiKey: 'k',
      model: 'o3',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBe('Launch schedule')
    expect(body.max_completion_tokens).toBe(4096)
    expect(body.temperature).toBeUndefined()
  })

  test('reads a Gemini response', async () => {
    const fetchImpl: FetchLike = async (url) => {
      expect(url).toContain('generativelanguage.googleapis.com')
      return json(200, {
        candidates: [{ content: { parts: [{ text: 'Launch schedule' }] } }],
      })
    }

    const generator = new LlmContextUpdater({
      provider: 'gemini',
      apiKey: 'k',
      model: 'gemini-2.5-flash',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBe('Launch schedule')
  })

  test('reads a Mistral response from the EU endpoint, capped with max_tokens', async () => {
    let body: Record<string, unknown> = {}
    const fetchImpl: FetchLike = async (url, init) => {
      expect(url).toContain('api.eu.mistral.ai')
      expect(init.headers.authorization).toBe('Bearer k')
      body = JSON.parse(init.body) as Record<string, unknown>
      return json(200, {
        choices: [
          { message: { role: 'assistant', content: '"Launch schedule."' } },
        ],
      })
    }

    const generator = new LlmContextUpdater({
      provider: 'mistral',
      apiKey: 'k',
      model: 'mistral-small-latest',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBe('Launch schedule')
    expect(generator.name).toBe('llm:mistral')
    // The native chat endpoint caps output with `max_tokens`; there is no
    // `max_completion_tokens` and no reasoning budget, and temperature is
    // always accepted.
    expect(body.model).toBe('mistral-small-latest')
    expect(body.max_tokens).toBe(64)
    expect(body.max_completion_tokens).toBeUndefined()
    expect(body.temperature).toBe(0.2)
  })

  test('returns null when a provider answers with no text', async () => {
    const fetchImpl: FetchLike = async () => json(200, { content: [] })
    const generator = new LlmContextUpdater({
      provider: 'anthropic',
      apiKey: 'k',
      model: 'm',
      fetchImpl,
    })

    expect(await (await generator.update(INPUT))?.topic).toBeNull()
  })
})

describe('LLM_PROVIDERS', () => {
  test('mistral is a selectable provider with a default model', () => {
    expect(LLM_PROVIDERS).toContain('mistral')
    expect(DEFAULT_LLM_MODELS.mistral).toBe('mistral-small-latest')
  })
})

describe('sanitizeTopic', () => {
  test('strips quotes, fences and trailing punctuation', () => {
    expect(sanitizeTopic('"Launch schedule."')).toBe('Launch schedule')
    expect(sanitizeTopic('```\nLaunch schedule\n```')).toBe('Launch schedule')
    expect(sanitizeTopic('Launch schedule — Tuesday?')).toBe(
      'Launch schedule — Tuesday',
    )
  })

  test('keeps only the first line of a chatty answer', () => {
    expect(sanitizeTopic('Launch schedule\n\nLet me know if that works.')).toBe(
      'Launch schedule',
    )
  })

  test('collapses whitespace and returns null for nothing', () => {
    expect(sanitizeTopic('  Launch   schedule  ')).toBe('Launch schedule')
    expect(sanitizeTopic('   ')).toBeNull()
    expect(sanitizeTopic('""')).toBeNull()
  })

  test('caps a runaway label', () => {
    const long = 'a'.repeat(200)
    const result = sanitizeTopic(long)
    expect(result?.length).toBe(80)
    expect(result?.endsWith('…')).toBe(true)
  })
})
