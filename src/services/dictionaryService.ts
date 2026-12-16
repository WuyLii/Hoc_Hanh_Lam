import { DictionaryResult, DictionaryHistoryItem, LanguageCode } from '../types';
import { SupabaseService } from './supabaseService';

const HISTORY_KEY = 'hochanhlam_dictionary_history_v3';
const CACHE_KEY = 'hochanhlam_dictionary_cache_v3';

// In-memory & Persistent cache for fast repeat lookups
const memoryCache = new Map<string, DictionaryResult>();

function loadPersistentCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach(([key, val]) => memoryCache.set(key, val));
      }
    }
  } catch (_) {}
}

loadPersistentCache();

function savePersistentCache() {
  try {
    const entries = Array.from(memoryCache.entries()).slice(-300);
    localStorage.setItem(CACHE_KEY, JSON.stringify(entries));
  } catch (_) {}
}

function getCacheKey(query: string, language: LanguageCode): string {
  return `${language}:${query.trim().toLowerCase()}`;
}

export function getCachedDictionaryResult(
  query: string,
  language: LanguageCode
): DictionaryResult | null {
  const cacheKey = getCacheKey(query, language);
  const cached = memoryCache.get(cacheKey);
  if (!cached) return null;
  return {
    ...cached,
    fromCache: true,
  };
}

const inFlightRequests = new Map<string, Promise<DictionaryResult>>();

export async function lookupDictionaryApi(
  query: string,
  language: LanguageCode,
  mode: 'auto' | 'target_to_vi' | 'vi_to_target' = 'auto',
  forceRefresh = false
): Promise<DictionaryResult> {
  const cacheKey = getCacheKey(query, language);
  if (!forceRefresh && memoryCache.has(cacheKey)) {
    const cached = memoryCache.get(cacheKey)!;
    return {
      ...cached,
      fromCache: true,
    };
  }

  // Deduplicate identical in-flight requests
  if (!forceRefresh && inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey)!;
  }

  const runRequest = async (): Promise<DictionaryResult> => {
    const maxAttempts = 2;
    let lastError: any = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 22000);

      try {
        const response = await fetch('/api/gemini/dictionary-lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, language, mode, forceRefresh }),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          const fallbackMsg =
            response.status === 503 || response.status === 504 || response.status === 502
              ? 'Hệ thống tra từ điển đang bận hoặc khởi động lại. Vui lòng thử lại sau ít giây!'
              : response.status >= 500
              ? 'Máy chủ từ điển đang gặp sự cố tạm thời. Vui lòng thử lại sau ít giây!'
              : `Không thể tra cứu từ điển (${response.status})`;
          const msg = errorData.error || fallbackMsg;
          const err: any = new Error(msg);
          err.status = response.status;
          throw err;
        }

        const result: DictionaryResult = await response.json();
        if (result && result.found) {
          memoryCache.set(cacheKey, result);
          if (result.word) {
            memoryCache.set(getCacheKey(result.word, language), result);
          }
          savePersistentCache();
        }

        return result;
      } catch (err: any) {
        clearTimeout(timeoutId);
        lastError = err;

        if (err?.name === 'AbortError') {
          lastError = new Error('Quá trình tra cứu vượt quá thời gian chờ. Vui lòng bấm "Thử lại ngay"!');
        } else if (err?.message?.includes('Failed to fetch') || err?.message?.includes('NetworkError') || err?.name === 'TypeError') {
          lastError = new Error('Không thể kết nối đến máy chủ từ điển. Đang thử kết nối lại...');
        }

        // Do not waste time retrying deterministic 4xx client/quota errors
        if (err?.status && err.status >= 400 && err.status < 500) {
          break;
        }

        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
    }

    if (memoryCache.has(cacheKey)) {
      return {
        ...memoryCache.get(cacheKey)!,
        fromCache: true,
      };
    }

    const finalMessage = lastError?.message || 'Không thể tra từ điển lúc này. Vui lòng thử lại sau ít giây!';
    throw new Error(
      finalMessage.includes('Failed to fetch')
        ? 'Không thể kết nối đến máy chủ từ điển. Vui lòng kiểm tra đường truyền mạng hoặc thử lại!'
        : finalMessage
    );
  };

  const promise = runRequest();
  if (!forceRefresh) {
    inFlightRequests.set(cacheKey, promise);
  }
  try {
    return await promise;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}

export function getDictionaryHistory(): DictionaryHistoryItem[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    return JSON.parse(raw);
  } catch (e) {
    console.error('Failed to load dictionary history:', e);
    return [];
  }
}

export async function syncDictionaryHistoryFromSupabase(userId = 'shared'): Promise<DictionaryHistoryItem[]> {
  try {
    const remote = await SupabaseService.fetchDictionaryHistory(userId);
    if (!remote || remote.length === 0) return getDictionaryHistory();

    const local = getDictionaryHistory();
    const map = new Map<string, DictionaryHistoryItem>();

    // Put local first
    local.forEach((item) => map.set(item.id, item));
    // Merge remote
    remote.forEach((item) => {
      if (!map.has(item.id)) {
        map.set(item.id, item);
      } else {
        const existing = map.get(item.id)!;
        map.set(item.id, {
          ...existing,
          isStarred: existing.isStarred || item.isStarred,
        });
      }
    });

    const merged = Array.from(map.values())
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 100);

    localStorage.setItem(HISTORY_KEY, JSON.stringify(merged));
    return merged;
  } catch {
    return getDictionaryHistory();
  }
}

export function saveDictionaryHistory(item: Omit<DictionaryHistoryItem, 'id' | 'timestamp'>, userId = 'shared'): DictionaryHistoryItem[] {
  try {
    const current = getDictionaryHistory();
    const filtered = current.filter(
      (h) => !(h.language === item.language && h.query.toLowerCase() === item.query.toLowerCase())
    );

    const newItem: DictionaryHistoryItem = {
      ...item,
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      timestamp: new Date().toISOString(),
    };

    const updated = [newItem, ...filtered].slice(0, 100); // Keep last 100
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));

    // Save to Supabase
    SupabaseService.saveDictionaryHistoryItem(newItem, userId).catch(() => {});

    return updated;
  } catch (e) {
    console.error('Failed to save dictionary history:', e);
    return [];
  }
}

export function toggleStarHistoryItem(id: string, userId = 'shared'): DictionaryHistoryItem[] {
  try {
    const current = getDictionaryHistory();
    let updatedItem: DictionaryHistoryItem | null = null;
    const updated = current.map((item) => {
      if (item.id === id) {
        updatedItem = { ...item, isStarred: !item.isStarred };
        return updatedItem;
      }
      return item;
    });
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));

    if (updatedItem) {
      SupabaseService.saveDictionaryHistoryItem(updatedItem, userId).catch(() => {});
    }

    return updated;
  } catch (e) {
    console.error('Failed to toggle star:', e);
    return [];
  }
}

export function removeHistoryItem(id: string): DictionaryHistoryItem[] {
  try {
    const current = getDictionaryHistory();
    const updated = current.filter((item) => item.id !== id);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updated));

    SupabaseService.deleteDictionaryHistoryItem(id).catch(() => {});

    return updated;
  } catch (e) {
    console.error('Failed to remove history item:', e);
    return [];
  }
}

export function clearDictionaryHistory(userId = 'shared'): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
    SupabaseService.clearDictionaryHistory(userId).catch(() => {});
  } catch (e) {
    console.error('Failed to clear dictionary history:', e);
  }
}
