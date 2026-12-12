const { FALLBACK_WORDS, CATEGORIES } = require('./fallbackWords');

const DEFAULT_TIMEOUT_MS = Number(process.env.WORD_FETCH_TIMEOUT_MS || 4000);
const DEFAULT_CACHE_TTL_MS = Number(process.env.WORD_CACHE_TTL_MS || 30 * 60 * 1000);

// Small blocklist of offensive/inappropriate or overly obscure words
const BLOCKLIST = new Set([
  'porn', 'nazi', 'fuck', 'shit', 'bitch', 'cunt', 'whore', 'slut', 'dick', 'cock',
  'pussy', 'rape', 'kill', 'suicide', 'murder', 'terror', 'cocaine', 'heroin', 'meth',
  'penis', 'vagina', 'anus', 'boob', 'boobs', 'damn', 'hell', 'asshole', 'bastard'
]);

const CATEGORY_TOPICS = {
  Food: 'food+cooking+dish+fruit',
  Animals: 'animal+wildlife+mammal+bird',
  Places: 'place+building+landmark+nature',
  Movies: 'cinema+film+movie+theater',
  Sports: 'sport+athlete+olympic+game',
  Jobs: 'profession+occupation+career+worker',
  Countries: 'country+nation+continent',
  Objects: 'object+tool+gadget+furniture'
};

class WordService {
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.cache = new Map(); // category -> { words: string[], fetchedAt: number, source: 'network'|'fallback' }
  }

  getCategories() {
    return ['Random', ...CATEGORIES];
  }

  normalizeWordCandidate(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.length < 3 || trimmed.length > 12) return null;
    if (!/^[a-z]+$/.test(trimmed)) return null;
    if (BLOCKLIST.has(trimmed)) return null;
    return trimmed;
  }

  capitalize(word) {
    if (!word) return '';
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }

  async fetchJsonWithTimeout(url) {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('fetch is not available');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' }
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async getWordsForCategory(category) {
    const resolvedCategory = CATEGORIES.includes(category) ? category : 'Objects';
    const now = Date.now();
    const cached = this.cache.get(resolvedCategory);
    if (cached && now - cached.fetchedAt < this.cacheTtlMs && cached.words.length >= 20) {
      return cached;
    }

    const topic = CATEGORY_TOPICS[resolvedCategory] || resolvedCategory.toLowerCase();
    let usable = [];
    let source = 'fallback';

    try {
      const url = `https://api.datamuse.com/words?topics=${encodeURIComponent(topic)}&md=f&max=120`;
      const data = await this.fetchJsonWithTimeout(url);
      if (Array.isArray(data)) {
        const unique = new Set();
        for (const entry of data) {
          if (!entry || typeof entry.word !== 'string') continue;
          // Prefer common words if frequency tag is present
          const normalized = this.normalizeWordCandidate(entry.word);
          if (!normalized) continue;
          if (Array.isArray(entry.tags)) {
            const freqTag = entry.tags.find((t) => typeof t === 'string' && t.startsWith('f:'));
            if (freqTag) {
              const freq = parseFloat(freqTag.slice(2));
              if (!Number.isNaN(freq) && freq < 0.8) continue;
            }
          }
          unique.add(this.capitalize(normalized));
        }
        usable = Array.from(unique);
      }
    } catch (_err) {
      usable = [];
    }

    if (usable.length >= 20) {
      source = 'network';
    } else {
      const fallbackSet = new Set();
      for (const w of FALLBACK_WORDS[resolvedCategory] || []) {
        const norm = this.normalizeWordCandidate(w);
        if (norm) fallbackSet.add(this.capitalize(norm));
      }
      usable = Array.from(fallbackSet);
      source = 'fallback';
    }

    const result = { words: usable, fetchedAt: now, source };
    this.cache.set(resolvedCategory, result);
    return result;
  }

  isClueSafe(clueWord, secretWord) {
    const normClue = this.normalizeWordCandidate(clueWord);
    const normSecret = this.normalizeWordCandidate(secretWord);
    if (!normClue || !normSecret) return false;
    if (normClue === normSecret) return false;
    if (normClue.includes(normSecret) || normSecret.includes(normClue)) return false;
    if (normClue.length >= 4 && normSecret.length >= 4 && normClue.slice(0, 4) === normSecret.slice(0, 4)) {
      return false;
    }
    return true;
  }

  async generateImposterClue(secretWord, category) {
    const fallbackHint = `Category: ${category}`;
    try {
      const url = `https://api.datamuse.com/words?ml=${encodeURIComponent(secretWord.toLowerCase())}&max=25`;
      const data = await this.fetchJsonWithTimeout(url);
      if (Array.isArray(data)) {
        const candidates = [];
        for (const entry of data) {
          if (!entry || typeof entry.word !== 'string') continue;
          const norm = this.normalizeWordCandidate(entry.word);
          if (norm && this.isClueSafe(norm, secretWord)) {
            candidates.push(this.capitalize(norm));
          }
        }
        if (candidates.length > 0) {
          const picked = candidates[Math.floor(Math.random() * Math.min(candidates.length, 6))];
          return `Category: ${category} • Hint: ${picked}`;
        }
      }
    } catch (_err) {
      // Fallback safely to category only
    }
    return fallbackHint;
  }

  async pickWordAndClue({ requestedCategory, usedWords = new Set(), includeClue = true }) {
    const category =
      requestedCategory && CATEGORIES.includes(requestedCategory)
        ? requestedCategory
        : CATEGORIES[Math.floor(Math.random() * CATEGORIES.length)];

    const { words, source } = await this.getWordsForCategory(category);
    let available = words.filter((w) => !usedWords.has(w.toLowerCase()));

    // If all words in that category were somehow exhausted, blend in fallback words
    if (available.length === 0) {
      const fallbackPool = (FALLBACK_WORDS[category] || [])
        .map((w) => this.capitalize(w))
        .filter((w) => !usedWords.has(w.toLowerCase()));
      available = fallbackPool.length > 0 ? fallbackPool : words;
    }

    const secretWord = available[Math.floor(Math.random() * available.length)];
    let imposterClue = null;
    if (includeClue) {
      imposterClue = await this.generateImposterClue(secretWord, category);
      // Extra defensive check so the secret word never leaks inside clue string
      if (imposterClue.toLowerCase().includes(secretWord.toLowerCase())) {
        imposterClue = `Category: ${category}`;
      }
    }

    return {
      category,
      secretWord,
      imposterClue,
      source
    };
  }
}

module.exports = {
  WordService,
  BLOCKLIST,
  CATEGORIES
};
