import { GoogleGenerativeAI } from '@google/generative-ai'

// ---------------------------------------------------------------------------
// Retry helpers
// ---------------------------------------------------------------------------

const TRANSIENT_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504])

function isTransientError(err: unknown): boolean {
	if (err && typeof err === 'object' && 'status' in err) {
		return TRANSIENT_STATUS_CODES.has((err as { status: number }).status)
	}
	return false
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Retries `fn` up to `maxAttempts` times on transient errors (408 / 429 / 5xx).
 * Wait time doubles after each failure and a random jitter (0–500 ms) is added
 * to avoid thundering-herd retries from multiple clients.
 */
async function withRetry<T>(
	fn: () => Promise<T>,
	maxAttempts: number = 2,
	baseDelayMs: number = 500
): Promise<T> {
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			return await fn()
		} catch (err) {
			const isLast = attempt === maxAttempts - 1
			if (isLast || !isTransientError(err)) throw err

			const delay = baseDelayMs * 2 ** attempt + Math.random() * 500
			console.warn(
				`[gemini] Transient error on attempt ${attempt + 1}/${maxAttempts}. ` +
					`Retrying in ${Math.round(delay)}ms…`
			)
			await sleep(delay)
		}
	}
	// Unreachable, but satisfies TypeScript
	throw new Error('withRetry: exhausted all attempts')
}

const VALID_COLORS = [
	'blue',
	'green',
	'red',
	'amber',
	'purple',
	'teal',
	'orange',
	'pink',
	'indigo',
	'slate'
] as const

const VALID_LABELS = [
	'Dairy',
	'Meat & Poultry',
	'Seafood',
	'Bakery',
	'Fruits',
	'Vegetables',
	'Beverages',
	'Snacks',
	'Frozen Foods',
	'Cleaning',
	'Health & Beauty',
	'Pantry Staples',
	'Other'
]

const SYSTEM_PROMPT = `You are a grocery item classifier. Classify grocery items using these categories and colors.

Categories: ${VALID_LABELS.join(', ')}

Color mapping (pick the most fitting):
- Dairy → blue
- Meat & Poultry → red
- Seafood → teal
- Bakery → amber
- Fruits → orange or pink
- Vegetables → green
- Beverages → indigo
- Snacks → orange
- Frozen Foods → indigo
- Cleaning → slate
- Health & Beauty → purple
- Pantry Staples → amber
- Other → slate

Valid color keys: ${VALID_COLORS.join(', ')}

Always respond with ONLY valid JSON, no extra text or markdown.`

type Category = { label: string; color: string }

function getClient(): GoogleGenerativeAI {
	const key = process.env['GEMINI_API_KEY']
	if (!key) {
		throw new Error('GEMINI_API_KEY is not configured')
	}
	return new GoogleGenerativeAI(key)
}

function sanitizeCategory(raw: unknown): Category {
	if (
		raw &&
		typeof raw === 'object' &&
		'label' in raw &&
		'color' in raw &&
		typeof (raw as { label: unknown }).label === 'string' &&
		typeof (raw as { color: unknown }).color === 'string'
	) {
		const label = (raw as { label: string }).label.trim()
		const color = (raw as { color: string }).color.trim().toLowerCase()
		return {
			label: VALID_LABELS.includes(label) ? label : 'Other',
			color: (VALID_COLORS as readonly string[]).includes(color)
				? color
				: 'slate'
		}
	}
	return { label: 'Other', color: 'slate' }
}

export class CategorizationUnavailableError extends Error {
	constructor() {
		super('AI categorization is temporarily unavailable. Please try again shortly.')
		this.name = 'CategorizationUnavailableError'
	}
}

const PRIMARY_MODEL = 'gemini-3.6-flash'
const FALLBACK_MODEL = 'gemini-3.5-flash-lite'
const REQUEST_TIMEOUT_MS = 8000

function canSwitchModel(err: unknown): boolean {
	if (isTransientError(err)) return true
	if (err instanceof Error && /timeout|timed out|abort|fetch failed|network/i.test(err.message)) return true
	return !!err && typeof err === 'object' && 'status' in err && err.status === 404
}

async function generateCategoryJson<T>(prompt: string, parse: (value: unknown) => T): Promise<T> {
	const genAI = getClient()
	const models = [PRIMARY_MODEL, FALLBACK_MODEL]
	for (const modelName of models) {
		try {
			const model = genAI.getGenerativeModel({
				model: modelName,
				systemInstruction: SYSTEM_PROMPT,
				generationConfig: { responseMimeType: 'application/json' }
			}, { timeout: REQUEST_TIMEOUT_MS })
			const result = await withRetry(() => model.generateContent(prompt))
			const json = result.response.text().trim().replace(/^```json?\s*/i, '').replace(/\s*```$/i, '')
			try {
				return parse(JSON.parse(json) as unknown)
			} catch {
				console.warn(`[gemini] Invalid categorization response from ${modelName}`)
			}
		} catch (err) {
			if (!canSwitchModel(err)) throw err
			console.warn(`[gemini] Model ${modelName} unavailable; trying next model if configured`)
		}
	}
	throw new CategorizationUnavailableError()
}

function isCategory(value: unknown): value is Category {
	return !!value && typeof value === 'object' &&
		'label' in value && typeof value.label === 'string' && VALID_LABELS.includes(value.label) &&
		'color' in value && typeof value.color === 'string' &&
		(VALID_COLORS as readonly string[]).includes(value.color)
}

/** Classify a single grocery item by name. */
export async function classifyItem(name: string): Promise<Category> {
	return generateCategoryJson(
		`Classify this grocery item. Respond with ONLY JSON {"label":"...","color":"..."}\n\nItem: ${JSON.stringify(name)}`,
		(raw) => {
			if (!isCategory(raw)) throw new Error('Invalid category')
			return sanitizeCategory(raw)
		}
	)
}

/** Classify multiple grocery items in a single API call. */
export async function classifyItems(
	items: Array<{ id: string; name: string }>
): Promise<Array<{ id: string } & Category>> {
	if (items.length === 0) return []
	const expected = new Set(items.map((item) => item.id))
	return generateCategoryJson(
		`Classify each grocery item below. Respond with ONLY a JSON array: [{"id":"...","label":"...","color":"..."}, ...]\n\nItems:\n${JSON.stringify(items)}`,
		(raw) => {
			if (!Array.isArray(raw) || raw.length !== items.length) throw new Error('Incomplete categories')
			const seen = new Set<string>()
			return raw.map((entry: unknown) => {
				if (!isCategory(entry) || !('id' in entry) || typeof entry.id !== 'string' ||
					!expected.has(entry.id) || seen.has(entry.id)) throw new Error('Invalid item category')
				seen.add(entry.id)
				return { id: entry.id, ...sanitizeCategory(entry) }
			})
		}
	)
}
