import express from 'express';
import {
  handleChat,
  handleGenerateExample,
  handleRoleplay,
  handleCheckJournal,
  handleGenerateMockTest,
  handleOcrExtract,
  handleExtractTextbook,
  handleFillMissingBilingual,
  handleDictionaryLookup,
  getKeysStatus,
} from './geminiHandlers.ts';
import { fetchPublicSpreadsheet } from './sheetsHelper.ts';
import { cleanDeduplicateVocab, cleanDeduplicateGrammar } from '../utils/deduplicate.ts';
import { matchVocabulary } from '../utils/searchHelper.ts';
import { INITIAL_VOCABULARY, INITIAL_GRAMMAR } from '../data/seedData.ts';
import { handleTutorAgent, handleTutorAgentStream } from './tutorAgent.ts';

const app = express();
app.use(express.json({ limit: '50mb' }));

const ALLOWED_USER_FIELDS = new Set([
  'user_id',
  'ten',
  'avatar',
  'ngon_ngu_hoc',
  'cap_do',
  'muc_tieu',
  'ngay_tham_gia',
  'daily_target_minutes',
  'streak',
  'last_active_date',
  'total_points',
  'email',
]);

const ALLOWED_STORE_FIELDS = [
  'reviewSessions',
  'mockTests',
  'listeningExercises',
  'progressLogs',
  'journalEntries',
  'notifications',
  'chatHistory',
  'currentUser',
  'currentLanguage',
  'sheetsConfig',
] as const;

function sanitizeUserProfile(raw: any): any {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const clean: Record<string, any> = {};
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === 'pin_hash') {
      continue;
    }
    if (ALLOWED_USER_FIELDS.has(key)) {
      clean[key] = raw[key];
    }
  }
  return clean;
}

const createRateLimiter = (maxRequests: number, windowMs: number) => {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.method === 'GET' && (req.path === '/keys-status' || req.path === '/health')) {
      return next();
    }
    const now = Date.now();
    const ip = String(req.headers['x-forwarded-for'] || req.ip || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    const entry = buckets.get(ip);
    if (!entry || now > entry.resetAt) {
      if (buckets.size > 1000) {
        for (const [k, v] of buckets.entries()) {
          if (now > v.resetAt) buckets.delete(k);
        }
      }
      buckets.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: `Bạn đang gửi quá nhiều yêu cầu. Vui lòng thử lại sau ${retrySec} giây.`,
      });
    }
    next();
  };
};

app.use((req, res, next) => {
  // Baseline security headers (avoid X-Frame-Options so embedded preview works cleanly)
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  // Strict same-origin / host-matched CORS instead of wildcard '*'
  const origin = req.headers.origin;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (origin) {
    try {
      const originUrl = new URL(origin);
      const isSameHost = Boolean(host) && originUrl.host === host;
      const isLocalDev = originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1';
      if (isSameHost || isLocalDev) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-client-id, x-gemini-api-key, x-gemini-api-key-2, x-gemini-key, x-gemini-key-1, x-gemini-key-2');
      } else if (req.method === 'OPTIONS') {
        return res.status(403).json({ error: 'Origin not allowed' });
      }
    } catch {
      if (req.method === 'OPTIONS') {
        return res.status(403).json({ error: 'Invalid origin' });
      }
    }
  }

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (!req.url.startsWith('/api') && req.url.startsWith('/')) {
    req.url = '/api' + req.url;
  }
  next();
});

app.use('/api/gemini', createRateLimiter(60, 60_000));
app.use('/api/sheets/fetch-public', createRateLimiter(20, 60_000));

// In-memory store for Vercel serverless instance with initial seed data
let memoryStore: Record<string, any> = {
  vocabulary: Array.isArray(INITIAL_VOCABULARY) ? cleanDeduplicateVocab(INITIAL_VOCABULARY) : [],
  grammar: Array.isArray(INITIAL_GRAMMAR) ? cleanDeduplicateGrammar(INITIAL_GRAMMAR) : [],
  decks: [],
  reviewSessions: [],
  mockTests: [],
  listeningExercises: [],
  progressLogs: [],
  journalEntries: [],
  notifications: [],
  chatHistory: [],
  lastUpdated: new Date().toISOString(),
};

const requireAdminAccess = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const adminToken = process.env.ADMIN_API_TOKEN;
  const provided = String(req.headers['x-admin-token'] || '');
  if (!adminToken || provided !== adminToken) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  next();
};

// Lightweight health check (no secrets exposed)
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    aiReady: Boolean(process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY_1 || process.env.GEMINI_API_KEY_2),
    timestamp: new Date().toISOString(),
  });
});

// 0. Gemini API Keys & Architecture Status (Admin-only)
app.get('/api/gemini/keys-status', requireAdminAccess, (req, res) => {
  try {
    const status = getKeysStatus({ headers: req.headers });
    res.json(status);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi kiểm tra trạng thái khóa API' });
  }
});

// 1. Cloud Store Sync & Stream
app.get('/api/sync/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'close');
  res.write(`data: ${JSON.stringify({ type: 'CONNECTED', lastUpdated: memoryStore.lastUpdated })}\n\n`);
  res.end();
});

app.get('/api/sync/status', (req, res) => {
  res.json({
    success: true,
    lastUpdated: memoryStore.lastUpdated || '',
    vocabCount: (memoryStore.vocabulary || []).length,
    grammarCount: (memoryStore.grammar || []).length,
    decksCount: (memoryStore.decks || []).length,
  });
});

app.get('/api/sync/store', (req, res) => {
  const safeStore = {
    ...memoryStore,
    currentUser: memoryStore.currentUser ? sanitizeUserProfile(memoryStore.currentUser) : memoryStore.currentUser,
  };
  res.json({
    success: true,
    store: safeStore,
    lastUpdated: memoryStore.lastUpdated || null,
  });
});

app.post('/api/sync/store', (req, res) => {
  try {
    const { store } = req.body || {};
    if (store && typeof store === 'object' && !Array.isArray(store)) {
      memoryStore.isCleared = false;
      if (Array.isArray(store.vocabulary)) {
        memoryStore.vocabulary = cleanDeduplicateVocab(store.vocabulary);
      }
      if (Array.isArray(store.grammar)) {
        memoryStore.grammar = cleanDeduplicateGrammar(store.grammar);
      }
      if (Array.isArray(store.decks)) {
        memoryStore.decks = store.decks;
      }
      for (const field of ALLOWED_STORE_FIELDS) {
        if (store[field] !== undefined && store[field] !== null) {
          memoryStore[field] = field === 'currentUser' ? sanitizeUserProfile(store[field]) : store[field];
        }
      }
      memoryStore.lastUpdated = new Date().toISOString();
    }
    res.json({
      success: true,
      store: memoryStore,
      lastUpdated: memoryStore.lastUpdated,
    });
  } catch (err: any) {
    console.error('Error in Vercel /api/sync/store:', err);
    res.status(500).json({ error: 'Lỗi khi lưu trữ dữ liệu đám mây' });
  }
});

app.post('/api/sync/clear-all', requireAdminAccess, (req, res) => {
  try {
    memoryStore = {
      vocabulary: [],
      grammar: [],
      decks: [],
      reviewSessions: [],
      mockTests: [],
      listeningExercises: [],
      progressLogs: [],
      journalEntries: [],
      notifications: [],
      chatHistory: [],
      lastUpdated: new Date().toISOString(),
      isCleared: true,
    };
    res.json({
      success: true,
      message: 'Đã xóa sạch toàn bộ dữ liệu trên hệ thống máy chủ Cloud',
      isCleared: true,
      lastUpdated: memoryStore.lastUpdated,
    });
  } catch (err: any) {
    console.error('Error in Vercel /api/sync/clear-all:', err);
    res.status(500).json({ error: 'Lỗi khi xóa dữ liệu trên máy chủ' });
  }
});

app.post('/api/sync/delete-words', (req, res) => {
  try {
    const { wordIds } = req.body || {};
    if (Array.isArray(wordIds) && wordIds.length > 0) {
      const idSet = new Set(wordIds);
      if (Array.isArray(memoryStore.vocabulary)) {
        memoryStore.vocabulary = memoryStore.vocabulary.filter((w: any) => !idSet.has(w.word_id));
      }
      memoryStore.lastUpdated = new Date().toISOString();
    }
    res.json({ success: true, count: wordIds?.length || 0, store: memoryStore });
  } catch (err: any) {
    console.error('Error in Vercel /api/sync/delete-words:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/delete-grammar', (req, res) => {
  try {
    const { grammarIds } = req.body || {};
    if (Array.isArray(grammarIds) && grammarIds.length > 0) {
      const idSet = new Set(grammarIds);
      if (Array.isArray(memoryStore.grammar)) {
        memoryStore.grammar = memoryStore.grammar.filter((g: any) => !idSet.has(g.grammar_id));
      }
      memoryStore.lastUpdated = new Date().toISOString();
    }
    res.json({ success: true, count: grammarIds?.length || 0, store: memoryStore });
  } catch (err: any) {
    console.error('Error in Vercel /api/sync/delete-grammar:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/reset-all-retention', (req, res) => {
  try {
    const { lang } = req.body || {};
    if (Array.isArray(memoryStore.vocabulary)) {
      memoryStore.vocabulary = memoryStore.vocabulary.map((w: any) => {
        if (!lang || w.ngon_ngu === lang) {
          return {
            ...w,
            retention_level: 'chua_danh_gia',
            srs_box: 0,
            srs_interval: 0,
            times_reviewed: 0,
            times_correct: 0,
            last_reviewed: null,
          };
        }
        return w;
      });
      memoryStore.lastUpdated = new Date().toISOString();
    }
    res.json({
      success: true,
      message: 'Đã gán tất cả từ vựng về trạng thái Chưa đánh giá trên Cloud',
      total: (memoryStore.vocabulary || []).length,
      lastUpdated: memoryStore.lastUpdated,
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi đặt lại mức độ ghi nhớ' });
  }
});

// 2. Google Sheets Fetch Public
app.post('/api/sheets/fetch-public', async (req, res) => {
  try {
    const { urlOrId } = req.body || {};
    if (!urlOrId || typeof urlOrId !== 'string') {
      return res.status(400).json({ error: 'Vui lòng cung cấp URL hoặc ID Google Sheets' });
    }
    const resData = await fetchPublicSpreadsheet(urlOrId);

    if (resData && resData.data) {
      const vocab = resData.data.vocabulary;
      if (Array.isArray(vocab) && vocab.length > 0) {
        memoryStore.vocabulary = cleanDeduplicateVocab([...(memoryStore.vocabulary || []), ...vocab]);
      }
      const gram = resData.data.grammar;
      if (Array.isArray(gram) && gram.length > 0) {
        memoryStore.grammar = cleanDeduplicateGrammar([...(memoryStore.grammar || []), ...gram]);
      }
      const dks = resData.data.decks;
      if (Array.isArray(dks) && dks.length > 0) memoryStore.decks = dks;

      memoryStore.lastUpdated = new Date().toISOString();
    }

    res.json(resData);
  } catch (error: any) {
    const msg = error?.message || '';
    if (msg.includes('không hợp lệ')) {
      return res.status(400).json({ error: msg });
    }
    console.error('Error in Vercel /api/sheets/fetch-public:', error);
    res.status(500).json({
      error: msg || 'Không thể đọc tệp Google Sheets.',
    });
  }
});

// 3. Gemini Endpoints
app.post('/api/gemini/ocr-extract', async (req, res) => {
  try {
    const result = await handleOcrExtract(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    console.error('Error in Vercel API /api/gemini/ocr-extract:', error);
    res.status(500).json({ error: error?.message || 'Lỗi khi trích xuất OCR' });
  }
});

app.post('/api/gemini/chat', async (req, res) => {
  try {
    const result = await handleChat(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi chat AI' });
  }
});

app.post('/api/tutor/agent', async (req, res) => {
  try {
    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
    const result = await handleTutorAgent(req.body, req.headers, clientIp);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi xử lý tác vụ Gia sư AI' });
  }
});

app.post('/api/tutor/agent/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof (res as any).flushHeaders === 'function') {
    (res as any).flushHeaders();
  }

  const sendEvent = (payload: any) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  try {
    const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
    const finalResult = await handleTutorAgentStream(req.body, req.headers, clientIp, (deltaText) => {
      sendEvent({ type: 'chunk', text: deltaText });
    });
    sendEvent({ type: 'done', data: finalResult });
  } catch (error: any) {
    console.error('Error in Vercel /api/tutor/agent/stream:', error);
    sendEvent({ type: 'error', error: error?.message || 'Lỗi xử lý luồng Gia sư AI' });
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});

app.post('/api/gemini/generate-example', async (req, res) => {
  try {
    const result = await handleGenerateExample(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi tạo ví dụ' });
  }
});

app.post('/api/gemini/roleplay', async (req, res) => {
  try {
    const result = await handleRoleplay(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi roleplay' });
  }
});

app.post('/api/gemini/check-journal', async (req, res) => {
  try {
    const result = await handleCheckJournal(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi chấm bài' });
  }
});

app.post('/api/gemini/correct-journal', async (req, res) => {
  try {
    const result = await handleCheckJournal(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi chấm bài' });
  }
});

app.post('/api/gemini/mock-test', async (req, res) => {
  try {
    const result = await handleGenerateMockTest(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi tạo đề thi' });
  }
});

app.post('/api/gemini/generate-mock-test', async (req, res) => {
  try {
    const result = await handleGenerateMockTest(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Lỗi tạo đề thi' });
  }
});

app.post('/api/gemini/extract-textbook', async (req, res) => {
  try {
    const result = await handleExtractTextbook(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    console.error('Error in Vercel API /api/gemini/extract-textbook:', error);
    const isTimeout = error?.message?.includes('503') || error?.message?.includes('Deadline expired') || error?.status === 503;
    const errorMessage = isTimeout
      ? 'Quá trình phân tích tài liệu mất quá nhiều thời gian hoặc tệp quá lớn (Lỗi 503: Quá thời gian chờ). Vui lòng thử lại với một phần chương ngắn hơn hoặc dán nội dung văn bản trực tiếp.'
      : (error?.message || 'Lỗi khi xử lý bóc tách sách');
    res.status(500).json({ error: errorMessage });
  }
});

// 7b. AI Auto-fill Missing Bilingual Cross-meanings
app.post('/api/gemini/fill-missing-bilingual', async (req, res) => {
  try {
    const result = await handleFillMissingBilingual(req.body, req.headers);
    res.json(result);
  } catch (error: any) {
    console.error('Error in Vercel API /api/gemini/fill-missing-bilingual:', error);
    res.status(500).json({ error: error?.message || 'Lỗi khi bổ sung nghĩa song ngữ đối ứng' });
  }
});

// 7.5. Deep Academic Bilingual Dictionary Lookup (2 Dedicated Isolated Models)
app.post('/api/gemini/dictionary-lookup', async (req, res) => {
  try {
    const rawQuery = String(req.body?.query ?? req.body?.word ?? req.body?.term ?? '').trim();
    if (!rawQuery) {
      return res.status(400).json({ error: 'Từ khóa tra cứu không được để trống' });
    }
    const result = await handleDictionaryLookup({ ...req.body, query: rawQuery }, req.headers, memoryStore.vocabulary);
    res.json(result);
  } catch (error: any) {
    console.error('Error in Vercel API /api/gemini/dictionary-lookup:', error);
    res.status(500).json({ error: error?.message || 'Lỗi khi tra cứu từ điển' });
  }
});

// Direct Vocabulary REST Endpoints
app.get('/api/vocabulary', (req, res) => {
  try {
    const { lang, search, topic, level, limit, page } = req.query;
    let list = memoryStore.vocabulary || [];
    if (lang) {
      list = list.filter((item: any) => item.ngon_ngu === lang);
    }
    if (topic && topic !== 'ALL') {
      list = list.filter((item: any) => item.chu_de === topic);
    }
    if (level && level !== 'ALL') {
      list = list.filter((item: any) => item.cap_do === level || (item.cap_do && item.cap_do.includes(String(level))));
    }
    if (search) {
      const q = String(search).trim();
      const scoredList: { item: any; score: number }[] = [];
      for (const item of list) {
        const matchRes = matchVocabulary(item, q, 'both');
        if (matchRes.matches) {
          scoredList.push({ item, score: matchRes.score });
        }
      }
      scoredList.sort((a, b) => b.score - a.score);
      list = scoredList.map((entry) => entry.item);
    }
    const total = list.length;
    if (limit && page) {
      const lim = parseInt(String(limit), 10) || 50;
      const pg = parseInt(String(page), 10) || 1;
      const start = (pg - 1) * lim;
      list = list.slice(start, start + lim);
    }
    res.json({
      success: true,
      total,
      vocabulary: list,
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi đọc từ vựng từ máy chủ' });
  }
});

app.post('/api/vocabulary', (req, res) => {
  try {
    const item = req.body;
    if (!item || !item.tu) {
      return res.status(400).json({ error: 'Thiếu thông tin từ vựng' });
    }
    if (!item.word_id) {
      item.word_id = `w_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    }
    if (!item.created_at) {
      item.created_at = new Date().toISOString().split('T')[0];
    }
    if (!Array.isArray(memoryStore.vocabulary)) {
      memoryStore.vocabulary = [];
    }
    const existingIdx = memoryStore.vocabulary.findIndex((w: any) => w.word_id === item.word_id);
    if (existingIdx >= 0) {
      memoryStore.vocabulary[existingIdx] = { ...memoryStore.vocabulary[existingIdx], ...item };
    } else {
      item.retention_level = item.retention_level || 'chua_danh_gia';
      memoryStore.vocabulary.unshift(item);
    }
    memoryStore.vocabulary = cleanDeduplicateVocab(memoryStore.vocabulary);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, item, total: memoryStore.vocabulary.length });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi lưu từ vựng' });
  }
});

app.post('/api/vocabulary/batch-add', (req, res) => {
  try {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.json({ success: true, count: 0 });
    }
    if (!Array.isArray(memoryStore.vocabulary)) memoryStore.vocabulary = [];
    memoryStore.vocabulary = cleanDeduplicateVocab([...items, ...memoryStore.vocabulary]);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, count: items.length, total: memoryStore.vocabulary.length, lastUpdated: memoryStore.lastUpdated });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi thêm hàng loạt từ vựng' });
  }
});

const updateWordInVercelMemory = (wordId: string, updates: any) => {
  if (!Array.isArray(memoryStore.vocabulary)) memoryStore.vocabulary = [];
  const searchId = String(wordId || '').trim();
  const searchTu = String(updates?.tu || '').trim().toLowerCase();
  const searchLang = String(updates?.ngon_ngu || '').trim().toLowerCase();

  let idx = searchId ? memoryStore.vocabulary.findIndex((w: any) => w.word_id === searchId) : -1;
  if (idx < 0 && searchTu) {
    idx = memoryStore.vocabulary.findIndex(
      (w: any) =>
        (w.tu || '').trim().toLowerCase() === searchTu &&
        (!searchLang || (w.ngon_ngu || '').trim().toLowerCase() === searchLang)
    );
  }

  if (idx >= 0) {
    memoryStore.vocabulary[idx] = { ...memoryStore.vocabulary[idx], ...updates };
    memoryStore.lastUpdated = new Date().toISOString();
    return memoryStore.vocabulary[idx];
  }

  const newItem = {
    word_id: searchId || `w_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    tu: updates?.tu || '',
    nghia: updates?.nghia || '',
    ngon_ngu: updates?.ngon_ngu || 'en',
    retention_level: updates?.retention_level || 'chua_danh_gia',
    ...updates,
  };
  memoryStore.vocabulary.unshift(newItem);
  memoryStore.lastUpdated = new Date().toISOString();
  return newItem;
};

app.put('/api/vocabulary/:id', (req, res) => {
  try {
    const updatedItem = updateWordInVercelMemory(req.params.id, req.body || {});
    res.json({ success: true, item: updatedItem, lastUpdated: memoryStore.lastUpdated });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi cập nhật từ vựng' });
  }
});

app.post('/api/vocabulary/status-update', (req, res) => {
  try {
    const updates = req.body || {};
    const wordId = updates.word_id || String(req.query.id || '');
    const updatedItem = updateWordInVercelMemory(wordId, updates);
    res.json({ success: true, item: updatedItem, lastUpdated: memoryStore.lastUpdated });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi cập nhật trạng thái từ vựng' });
  }
});

app.delete('/api/vocabulary/:id', (req, res) => {
  try {
    if (!Array.isArray(memoryStore.vocabulary)) memoryStore.vocabulary = [];
    const before = memoryStore.vocabulary.length;
    memoryStore.vocabulary = memoryStore.vocabulary.filter((w: any) => w.word_id !== req.params.id);
    const deleted = before > memoryStore.vocabulary.length;
    if (deleted) memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, deleted, total: memoryStore.vocabulary.length });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi xóa từ vựng' });
  }
});

app.post('/api/vocabulary/batch-delete', (req, res) => {
  try {
    const { ids } = req.body || {};
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'Danh sách ID không hợp lệ' });
    const idSet = new Set(ids);
    if (!Array.isArray(memoryStore.vocabulary)) memoryStore.vocabulary = [];
    memoryStore.vocabulary = memoryStore.vocabulary.filter((w: any) => !idSet.has(w.word_id));
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, total: memoryStore.vocabulary.length });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi xóa hàng loạt từ vựng' });
  }
});

// Direct Grammar REST Endpoints
app.get('/api/grammar', (req, res) => {
  try {
    const { lang } = req.query;
    let list = memoryStore.grammar || [];
    if (lang) list = list.filter((g: any) => g.ngon_ngu === lang);
    res.json({ success: true, grammar: list, total: list.length });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi đọc ngữ pháp' });
  }
});

app.post('/api/grammar', (req, res) => {
  try {
    const item = req.body;
    if (!item || !item.cau_truc) return res.status(400).json({ error: 'Thiếu cấu trúc ngữ pháp' });
    if (!item.grammar_id) item.grammar_id = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    if (!Array.isArray(memoryStore.grammar)) memoryStore.grammar = [];
    memoryStore.grammar.unshift(item);
    memoryStore.grammar = cleanDeduplicateGrammar(memoryStore.grammar);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, item });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi lưu ngữ pháp' });
  }
});

app.post('/api/grammar/batch-add', (req, res) => {
  try {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) return res.json({ success: true, count: 0 });
    if (!Array.isArray(memoryStore.grammar)) memoryStore.grammar = [];
    memoryStore.grammar = cleanDeduplicateGrammar([...items, ...memoryStore.grammar]);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, count: items.length, total: memoryStore.grammar.length, lastUpdated: memoryStore.lastUpdated });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi thêm hàng loạt ngữ pháp' });
  }
});

app.put('/api/grammar/:id', (req, res) => {
  try {
    if (!Array.isArray(memoryStore.grammar)) memoryStore.grammar = [];
    const idx = memoryStore.grammar.findIndex((g: any) => g.grammar_id === req.params.id);
    if (idx >= 0) {
      memoryStore.grammar[idx] = { ...memoryStore.grammar[idx], ...(req.body || {}) };
      memoryStore.lastUpdated = new Date().toISOString();
      res.json({ success: true, item: memoryStore.grammar[idx] });
    } else {
      res.status(404).json({ error: 'Không tìm thấy mục ngữ pháp' });
    }
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi cập nhật ngữ pháp' });
  }
});

app.delete('/api/grammar/:id', (req, res) => {
  try {
    if (!Array.isArray(memoryStore.grammar)) memoryStore.grammar = [];
    memoryStore.grammar = memoryStore.grammar.filter((g: any) => g.grammar_id !== req.params.id);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, total: memoryStore.grammar.length });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi xóa ngữ pháp' });
  }
});

// Direct Decks REST Endpoints
app.get('/api/decks', (req, res) => {
  res.json({ success: true, decks: memoryStore.decks || [] });
});

app.post('/api/decks', (req, res) => {
  try {
    const deck = req.body;
    if (!deck || !deck.ten_bo) return res.status(400).json({ error: 'Thiếu tên bộ thẻ' });
    if (!deck.deck_id) deck.deck_id = `deck_${Date.now()}`;
    if (!Array.isArray(memoryStore.decks)) memoryStore.decks = [];
    const idx = memoryStore.decks.findIndex((d: any) => d.deck_id === deck.deck_id);
    if (idx >= 0) memoryStore.decks[idx] = { ...memoryStore.decks[idx], ...deck };
    else memoryStore.decks.unshift(deck);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, deck });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi lưu bộ thẻ' });
  }
});

app.delete('/api/decks/:id', (req, res) => {
  try {
    if (!Array.isArray(memoryStore.decks)) memoryStore.decks = [];
    memoryStore.decks = memoryStore.decks.filter((d: any) => d.deck_id !== req.params.id);
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, deckId: req.params.id });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi xóa bộ thẻ' });
  }
});

// User Profile REST Endpoint
app.put('/api/user', (req, res) => {
  try {
    const safeUpdates = sanitizeUserProfile(req.body || {});
    memoryStore.currentUser = sanitizeUserProfile({ ...(memoryStore.currentUser || {}), ...safeUpdates });
    memoryStore.lastUpdated = new Date().toISOString();
    res.json({ success: true, user: memoryStore.currentUser });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi cập nhật người dùng' });
  }
});

// Database SQL Schema & Export Endpoints (Admin-only)
app.get('/api/database/sql-schema', requireAdminAccess, (_req, res) => {
  const schemaSql = `CREATE TABLE IF NOT EXISTS vocabulary (word_id VARCHAR(100) PRIMARY KEY, tu VARCHAR(255) NOT NULL, nghia TEXT NOT NULL, phien_am VARCHAR(255), loai_tu VARCHAR(100), vi_du TEXT, vi_du_dich TEXT, nghia_tieng_han TEXT, nghia_tieng_anh TEXT, ngon_ngu VARCHAR(10) NOT NULL DEFAULT 'en', chu_de VARCHAR(100), cap_do VARCHAR(100));\nCREATE TABLE IF NOT EXISTS grammar (grammar_id VARCHAR(100) PRIMARY KEY, cau_truc VARCHAR(255) NOT NULL, giai_thich TEXT NOT NULL, vi_du TEXT, vi_du_dich TEXT, ngon_ngu VARCHAR(10) NOT NULL DEFAULT 'en', cap_do VARCHAR(100), chu_de VARCHAR(100));\n`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(schemaSql);
});

app.post('/api/database/export-sql', requireAdminAccess, (_req, res) => {
  try {
    const vocab = memoryStore.vocabulary || [];
    const grammar = memoryStore.grammar || [];
    const escapeSql = (str: any) => (str ? `'${String(str).replace(/'/g, "''")}'` : 'NULL');
    let sql = `-- Polyglot Hub SQL Dump (${new Date().toISOString()})\n\nBEGIN;\n\n`;
    vocab.forEach((v: any) => {
      sql += `INSERT INTO vocabulary (word_id, tu, nghia, phien_am, loai_tu, vi_du, vi_du_dich, nghia_tieng_han, nghia_tieng_anh, ngon_ngu, chu_de, cap_do) VALUES (${escapeSql(v.word_id)}, ${escapeSql(v.tu)}, ${escapeSql(v.nghia)}, ${escapeSql(v.phien_am)}, ${escapeSql(v.loai_tu)}, ${escapeSql(v.vi_du)}, ${escapeSql(v.vi_du_dich)}, ${escapeSql(v.nghia_tieng_han)}, ${escapeSql(v.nghia_tieng_anh)}, ${escapeSql(v.ngon_ngu)}, ${escapeSql(v.chu_de)}, ${escapeSql(v.cap_do)}) ON CONFLICT (word_id) DO NOTHING;\n`;
    });
    grammar.forEach((g: any) => {
      sql += `INSERT INTO grammar (grammar_id, cau_truc, giai_thich, vi_du, vi_du_dich, ngon_ngu, cap_do, chu_de) VALUES (${escapeSql(g.grammar_id)}, ${escapeSql(g.cau_truc)}, ${escapeSql(g.giai_thich || g.y_nghia)}, ${escapeSql(g.vi_du)}, ${escapeSql(g.vi_du_dich)}, ${escapeSql(g.ngon_ngu)}, ${escapeSql(g.cap_do)}, ${escapeSql(g.chu_de)}) ON CONFLICT (grammar_id) DO NOTHING;\n`;
    });
    sql += `\nCOMMIT;\n`;
    res.setHeader('Content-Type', 'application/sql; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="polyglot_hub_database_backup.sql"');
    res.send(sql);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Lỗi xuất file SQL' });
  }
});

app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Global JSON error fallback (prevents Express HTML 500 responses on bad payloads or unexpected exceptions)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled API error in Vercel handler:', err);
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({
    error: status === 413
      ? 'Dữ liệu gửi lên vượt quá dung lượng cho phép.'
      : status === 400
      ? 'Dữ liệu gửi lên không hợp lệ.'
      : 'Hệ thống máy chủ tạm thời gặp sự cố. Vui lòng thử lại sau ít giây!',
  });
});

export default app;
