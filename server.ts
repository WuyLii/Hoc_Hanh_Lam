import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  handleOcrExtract,
  handleExtractTextbook,
  handleFillMissingBilingual,
  handleDictionaryLookup,
  handleChat,
  handleGenerateExample,
  handleRoleplay,
  handleCheckJournal,
  handleGenerateMockTest,
  formatGeminiError,
  getKeysStatus,
} from './src/server/geminiHandlers.ts';
import { fetchPublicSpreadsheet } from './src/server/sheetsHelper.ts';
import { cleanDeduplicateVocab, cleanDeduplicateGrammar } from './src/utils/deduplicate.ts';
import { matchVocabulary } from './src/utils/searchHelper.ts';
import { INITIAL_VOCABULARY, INITIAL_GRAMMAR } from './src/data/seedData.ts';
import { handleTutorAgent, handleTutorAgentStream } from './src/server/tutorAgent.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Persistent Server Cloud Store for Cross-Device & Cross-Browser Sync
const STORE_FILE = fs.existsSync(path.join(__dirname, 'cloud_store.json'))
  ? path.join(__dirname, 'cloud_store.json')
  : path.join(__dirname, '../cloud_store.json');

interface CloudStore {
  vocabulary?: any[];
  grammar?: any[];
  decks?: any[];
  reviewSessions?: any[];
  mockTests?: any[];
  listeningExercises?: any[];
  progressLogs?: any[];
  journalEntries?: any[];
  notifications?: any[];
  chatHistory?: any[];
  currentUser?: any;
  currentLanguage?: string;
  sheetsConfig?: any;
  lastUpdated?: string;
}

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

function loadMemoryStore(): CloudStore & { isCleared?: boolean } {
  let loaded: any = null;
  const targetFile = fs.existsSync(STORE_FILE)
    ? STORE_FILE
    : (fs.existsSync('/tmp/cloud_store.json') ? '/tmp/cloud_store.json' : STORE_FILE);

  if (fs.existsSync(targetFile)) {
    try {
      const content = fs.readFileSync(targetFile, 'utf-8');
      if (content && content.trim()) {
        loaded = JSON.parse(content);
      }
    } catch (e) {
      console.error('Failed to parse cloud store:', e);
    }
  }

  const initialVocab = Array.isArray(INITIAL_VOCABULARY) ? cleanDeduplicateVocab(INITIAL_VOCABULARY) : [];
  const initialGrammar = Array.isArray(INITIAL_GRAMMAR) ? cleanDeduplicateGrammar(INITIAL_GRAMMAR) : [];

  const defaultUser = {
    user_id: 'user_1',
    ten: 'Học viên',
    avatar: '🎓',
    ngon_ngu_hoc: 'en',
    cap_do: {
      en: 'A1 - Sơ cấp',
      ko: 'TOPIK 1 (Sơ cấp 1)',
      zh: 'HSK 1',
    },
    muc_tieu: {
      en: 'Mở rộng từ vựng và giao tiếp tiếng Anh',
      ko: 'Học tiếng Hàn hiệu quả',
      zh: 'Học tiếng Trung thực chiến',
    },
    total_points: 0,
  };

  const store: CloudStore & { isCleared?: boolean } = {
    vocabulary: (loaded && Array.isArray(loaded.vocabulary) && loaded.vocabulary.length > 0)
      ? cleanDeduplicateVocab(loaded.vocabulary).map((w: any) => ({ ...w, retention_level: w.retention_level || 'chua_danh_gia' }))
      : initialVocab.map((w: any) => ({ ...w, retention_level: 'chua_danh_gia' })),
    grammar: (loaded && Array.isArray(loaded.grammar) && loaded.grammar.length > 0)
      ? cleanDeduplicateGrammar(loaded.grammar)
      : initialGrammar,
    decks: (loaded && Array.isArray(loaded.decks)) ? loaded.decks : [],
    reviewSessions: (loaded && Array.isArray(loaded.reviewSessions)) ? loaded.reviewSessions : [],
    mockTests: (loaded && Array.isArray(loaded.mockTests)) ? loaded.mockTests : [],
    listeningExercises: (loaded && Array.isArray(loaded.listeningExercises)) ? loaded.listeningExercises : [],
    progressLogs: (loaded && Array.isArray(loaded.progressLogs)) ? loaded.progressLogs : [],
    journalEntries: (loaded && Array.isArray(loaded.journalEntries)) ? loaded.journalEntries : [],
    notifications: (loaded && Array.isArray(loaded.notifications)) ? loaded.notifications : [],
    chatHistory: (loaded && Array.isArray(loaded.chatHistory)) ? loaded.chatHistory : [],
    currentUser: loaded?.currentUser ? sanitizeUserProfile(loaded.currentUser) : defaultUser,
    currentLanguage: loaded?.currentLanguage || 'ko',
    sheetsConfig: loaded?.sheetsConfig || {
      scriptUrl: '',
      spreadsheetUrlOrId: '',
      spreadsheetId: '',
      autoSync: false,
      syncIntervalHours: 24,
      lastSyncedAt: '',
    },
    lastUpdated: loaded?.lastUpdated || new Date().toISOString(),
    isCleared: false,
  };

  return store;
}

let memoryStore = loadMemoryStore();

let saveStoreTimeout: NodeJS.Timeout | null = null;
let isSavingStore = false;
let pendingSave = false;

async function doSaveMemoryStore() {
  if (isSavingStore) {
    pendingSave = true;
    return;
  }
  isSavingStore = true;
  pendingSave = false;
  try {
    const data = JSON.stringify(memoryStore);
    try {
      await fs.promises.writeFile(STORE_FILE, data, 'utf-8');
    } catch (fsErr) {
      try {
        await fs.promises.writeFile('/tmp/cloud_store.json', data, 'utf-8');
      } catch (tmpErr) {
        // Ignore read-only filesystem error in serverless environment
      }
    }
  } catch (e) {
    console.error('Failed to save cloud store:', e);
  } finally {
    isSavingStore = false;
    if (pendingSave) {
      setTimeout(doSaveMemoryStore, 100);
    }
  }
}

function saveMemoryStore(immediate = false) {
  if (saveStoreTimeout) {
    clearTimeout(saveStoreTimeout);
    saveStoreTimeout = null;
  }
  if (immediate) {
    doSaveMemoryStore();
  } else {
    saveStoreTimeout = setTimeout(doSaveMemoryStore, 200);
  }
}

// Persist the loaded/seeded store to ensure cloud_store.json exists with valid data
saveMemoryStore(true);

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '100mb' }));
  app.use(express.urlencoded({ limit: '100mb', extended: true }));

  // Baseline security headers (avoid X-Frame-Options so embedded preview works cleanly)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Lightweight per-IP rate limiter for AI and external fetch routes to protect free-tier quota
  const createRateLimiter = (maxRequests: number, windowMs: number) => {
    const buckets = new Map<string, { count: number; resetAt: number }>();
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (req.method === 'GET' && req.path === '/keys-status') {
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

  app.use('/api/gemini', createRateLimiter(60, 60_000));
  app.use('/api/sheets/fetch-public', createRateLimiter(20, 60_000));

  // Nén Gzip siêu tốc cho JSON lớn (như /api/sync/store) giúp giảm 4-6x dung lượng truyền tải qua mạng
  app.use((req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding.includes('gzip') || req.path.includes('/stream') || req.path.includes('/events')) {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = (body: any) => {
      try {
        const jsonStr = JSON.stringify(body);
        if (jsonStr && jsonStr.length > 1536) {
          const compressed = zlib.gzipSync(Buffer.from(jsonStr, 'utf-8'), { level: 6 });
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          return res.send(compressed);
        }
      } catch {}
      return origJson(body);
    };
    next();
  });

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

  // 1. General Language AI Chat & Multi-modal Image Analysis
  app.post('/api/gemini/chat', async (req, res) => {
    try {
      const result = await handleChat(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/chat:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi kết nối với máy chủ Gia sư AI' });
    }
  });

  // 1b. Enhanced Multi-task Tutor Agent with Safe Action System
  app.post('/api/tutor/agent', async (req, res) => {
    try {
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const result = await handleTutorAgent(req.body, req.headers, clientIp);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/tutor/agent:', error);
      res.status(500).json({ error: error?.message || 'Lỗi xử lý tác vụ Gia sư AI' });
    }
  });

  // 1c. Real-time SSE Streaming Tutor Agent (hiển thị chữ ngay sau ~300-500ms)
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
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const finalResult = await handleTutorAgentStream(req.body, req.headers, clientIp, (deltaText) => {
        sendEvent({ type: 'chunk', text: deltaText });
      });
      sendEvent({ type: 'done', data: finalResult });
    } catch (error: any) {
      console.error('Error in /api/tutor/agent/stream:', error);
      sendEvent({ type: 'error', error: error?.message || 'Lỗi xử lý luồng Gia sư AI' });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // 2. Vocabulary Enrichment & Auto Example Generator
  app.post('/api/gemini/generate-example', async (req, res) => {
    try {
      const result = await handleGenerateExample(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/generate-example:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi tạo dữ liệu từ vựng' });
    }
  });

  // 3. Situational Roleplay Conversation
  app.post('/api/gemini/roleplay', async (req, res) => {
    try {
      const result = await handleRoleplay(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/roleplay:', error);
      res.status(500).json({ error: error?.message || 'Lỗi hội thoại tình huống' });
    }
  });

  // 4. Learning Journal Grammar & Phrasing Review
  const handleJournalReview = async (req: express.Request, res: express.Response) => {
    try {
      const result = await handleCheckJournal(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in journal check endpoint:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi kiểm tra nhật ký' });
    }
  };

  app.post('/api/gemini/check-journal', handleJournalReview);
  app.post('/api/gemini/correct-journal', handleJournalReview);

  // 5. Dynamic Standardized Mock Test Generator (TOEIC/IELTS, TOPIK, HSK)
  const handleMockTestRequest = async (req: express.Request, res: express.Response) => {
    try {
      const result = await handleGenerateMockTest(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/generate-mock-test:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi tạo đề thi thử' });
    }
  };
  app.post('/api/gemini/generate-mock-test', handleMockTestRequest);
  app.post('/api/gemini/mock-test', handleMockTestRequest);

  // 6. OCR Photo Extractor to Vocabulary Deck (Supports Multiple Images)
  app.post('/api/gemini/ocr-extract', async (req, res) => {
    try {
      const data = await handleOcrExtract(req.body, req.headers);
      res.json(data);
    } catch (error: any) {
      console.error('Error in /api/gemini/ocr-extract:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi trích xuất từ ảnh' });
    }
  });

  // 7. Large Textbook & Language Book Full AI Extractor
  app.post('/api/gemini/extract-textbook', async (req, res) => {
    try {
      const result = await handleExtractTextbook(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/extract-textbook:', error);
      const isTimeout = error?.message?.includes('503') || error?.message?.includes('Deadline expired') || error?.status === 503;
      const errorMessage = isTimeout
        ? 'Quá trình phân tích tài liệu mất quá nhiều thời gian hoặc tệp quá lớn (Lỗi 503: Quá thời gian chờ). Vui lòng thử lại với một phần chương ngắn hơn hoặc dán nội dung văn bản trực tiếp.'
        : (error?.message || 'Lỗi khi xử lý bóc tách sách');
      res.status(500).json({ error: errorMessage });
    }
  });

  // 7b. AI Auto-fill Missing Bilingual Cross-meanings (Korean <-> English)
  app.post('/api/gemini/fill-missing-bilingual', async (req, res) => {
    try {
      const result = await handleFillMissingBilingual(req.body, req.headers);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/fill-missing-bilingual:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi bổ sung nghĩa song ngữ đối ứng' });
    }
  });

  // 7.5. Deep Academic Bilingual Dictionary Lookup (Anh-Việt, Hàn-Việt, Trung-Việt)
  app.post('/api/gemini/dictionary-lookup', async (req, res) => {
    try {
      const q = req.body?.query ?? req.body?.word ?? req.body?.term;
      if (!q || typeof q !== 'string' || !q.trim()) {
        return res.status(400).json({ error: 'Từ khóa tra cứu không được để trống' });
      }
      const result = await handleDictionaryLookup(req.body, req.headers, memoryStore.vocabulary);
      res.json(result);
    } catch (error: any) {
      console.error('Error in /api/gemini/dictionary-lookup:', error);
      res.status(500).json({ error: error?.message || 'Lỗi khi tra cứu từ điển' });
    }
  });

  // 8. Google Sheets Public / Shared URL Direct Fetch
  app.post('/api/sheets/fetch-public', async (req, res) => {
    try {
      const { urlOrId } = req.body;
      if (!urlOrId || typeof urlOrId !== 'string') {
        return res.status(400).json({ error: 'Vui lòng cung cấp URL hoặc ID Google Sheets' });
      }
      const resData = await fetchPublicSpreadsheet(urlOrId);
      res.json(resData);
    } catch (error: any) {
      const msg = error?.message || '';
      if (msg.includes('không hợp lệ')) {
        return res.status(400).json({ error: msg });
      }
      console.error('Error in /api/sheets/fetch-public:', error);
      res.status(500).json({
        error: msg || 'Không thể đọc tệp Google Sheets. Vui lòng đảm bảo tệp ở chế độ "Bất kỳ ai có đường liên kết đều có thể xem".',
      });
    }
  });

  // 9. Unified Cross-Device Cloud Store API (Safari, PWA, Chrome, Mobile Sync)
  app.use(['/api/sync', '/api/vocabulary', '/api/grammar', '/api/decks', '/api/user'], (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  // Server-Sent Events (SSE) for Real-Time Cross-Browser Database Push
  const sseClients = new Set<express.Response>();

  interface SyncEventPayload {
    type: string;
    data?: any;
    word?: any;
    words?: any[];
    item?: any;
    items?: any[];
    deck?: any;
    user?: any;
    wordIds?: string[];
    grammarIds?: string[];
    deckId?: string;
    lang?: string;
    lastUpdated?: string;
    senderId?: string;
  }

  const broadcastSync = (event: SyncEventPayload) => {
    event.lastUpdated = event.lastUpdated || memoryStore.lastUpdated || new Date().toISOString();
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    sseClients.forEach((client) => {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    });
  };

  // Heartbeat keep-alive every 15s to keep connections alive across mobile & reverse proxies
  setInterval(() => {
    sseClients.forEach((client) => {
      try {
        client.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    });
  }, 15000);

  app.get('/api/sync/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    sseClients.add(res);

    res.write(`data: ${JSON.stringify({ type: 'CONNECTED', lastUpdated: memoryStore.lastUpdated })}\n\n`);

    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  app.post('/api/sync/clear-all', requireAdminAccess, (req, res) => {
    try {
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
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
        sheetsConfig: {
          scriptUrl: '',
          spreadsheetUrlOrId: '',
          spreadsheetId: '',
          autoSync: false,
          syncIntervalHours: 24,
          lastSyncedAt: '',
        },
        lastUpdated: new Date().toISOString(),
        isCleared: true,
      };
      saveMemoryStore();
      broadcastSync({ type: 'STORE_CLEARED', lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({
        success: true,
        message: 'Đã xóa sạch toàn bộ dữ liệu trên hệ thống máy chủ Cloud',
        isCleared: true,
        lastUpdated: memoryStore.lastUpdated,
      });
    } catch (err: any) {
      console.error('Error in /api/sync/clear-all:', err);
      res.status(500).json({ error: 'Lỗi khi xóa dữ liệu trên máy chủ' });
    }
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

  app.post('/api/sync/reset-all-retention', (req, res) => {
    try {
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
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
        saveMemoryStore();
        broadcastSync({ type: 'RETENTION_RESET', lang, lastUpdated: memoryStore.lastUpdated, senderId });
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

  app.post('/api/sync/store', (req, res) => {
    try {
      const senderId = (req.headers['x-client-id'] || req.body?.store?.senderId || req.body?.senderId) as string | undefined;
      const { store } = req.body;
      if (store && typeof store === 'object') {
        memoryStore.isCleared = false;

        // Apply updated vocabulary directly with deduplication
        if (Array.isArray(store.vocabulary)) {
          const cleaned = cleanDeduplicateVocab(store.vocabulary);
          memoryStore.vocabulary = cleaned.map((w: any) => ({
            ...w,
            retention_level: w.retention_level || 'chua_danh_gia',
          }));
        }

        // Apply updated grammar directly
        if (Array.isArray(store.grammar)) {
          memoryStore.grammar = cleanDeduplicateGrammar(store.grammar);
        }

        // Decks
        if (Array.isArray(store.decks)) {
          memoryStore.decks = store.decks;
        }

        // Other metadata and progress
        const fields = [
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
        ];
        fields.forEach((k) => {
          if (store[k] !== undefined && store[k] !== null) {
            (memoryStore as any)[k] = k === 'currentUser' ? sanitizeUserProfile(store[k]) : store[k];
          }
        });

        memoryStore.lastUpdated = new Date().toISOString();
        saveMemoryStore();
        broadcastSync({ type: 'STORE_UPDATED', lastUpdated: memoryStore.lastUpdated, senderId });
      }
      res.json({
        success: true,
        store: memoryStore,
        lastUpdated: memoryStore.lastUpdated,
      });
    } catch (err: any) {
      console.error('Error in /api/sync/store:', err);
      res.status(500).json({ error: 'Lỗi khi lưu trữ dữ liệu đám mây' });
    }
  });

  app.post('/api/sync/delete-words', (req, res) => {
    try {
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      const { wordIds } = req.body;
      if (Array.isArray(wordIds) && wordIds.length > 0) {
        const idSet = new Set(wordIds);
        if (Array.isArray(memoryStore.vocabulary)) {
          memoryStore.vocabulary = memoryStore.vocabulary.filter((w: any) => !idSet.has(w.word_id));
        }
        memoryStore.lastUpdated = new Date().toISOString();
        saveMemoryStore();
        broadcastSync({ type: 'WORDS_DELETED', wordIds, lastUpdated: memoryStore.lastUpdated, senderId });
      }
      res.json({ success: true, count: wordIds?.length || 0, store: memoryStore });
    } catch (err: any) {
      console.error('Error in /api/sync/delete-words:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/sync/delete-grammar', (req, res) => {
    try {
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      const { grammarIds } = req.body;
      if (Array.isArray(grammarIds) && grammarIds.length > 0) {
        const idSet = new Set(grammarIds);
        if (Array.isArray(memoryStore.grammar)) {
          memoryStore.grammar = memoryStore.grammar.filter((g: any) => !idSet.has(g.grammar_id));
        }
        memoryStore.lastUpdated = new Date().toISOString();
        saveMemoryStore();
        broadcastSync({ type: 'GRAMMAR_DELETED', grammarIds, lastUpdated: memoryStore.lastUpdated, senderId });
      }
      res.json({ success: true, count: grammarIds?.length || 0, store: memoryStore });
    } catch (err: any) {
      console.error('Error in /api/sync/delete-grammar:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // 10. Direct Server REST APIs for Vocabulary (CRUD & Search directly on server disk)
  app.get('/api/vocabulary', (req, res) => {
    try {
      const { lang, search, topic, level, limit, page } = req.query;
      let list = memoryStore.vocabulary || [];

      if (lang) {
        list = list.filter((item) => item.ngon_ngu === lang);
      }
      if (topic && topic !== 'ALL') {
        list = list.filter((item) => item.chu_de === topic);
      }
      if (level && level !== 'ALL') {
        list = list.filter((item) => item.cap_do === level || (item.cap_do && item.cap_do.includes(String(level))));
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
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      if (!item || !item.tu) {
        return res.status(400).json({ error: 'Thiếu thông tin từ vựng' });
      }
      if (!item.word_id) {
        item.word_id = `w_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      }
      if (!item.created_at) {
        item.created_at = new Date().toISOString().split('T')[0];
      }
      if (!memoryStore.vocabulary) memoryStore.vocabulary = [];

      // Check if already exists
      const existingIdx = memoryStore.vocabulary.findIndex((w) => w.word_id === item.word_id);
      if (existingIdx >= 0) {
        memoryStore.vocabulary[existingIdx] = { ...memoryStore.vocabulary[existingIdx], ...item };
      } else {
        item.retention_level = item.retention_level || 'chua_danh_gia';
        memoryStore.vocabulary.unshift(item);
      }

      memoryStore.vocabulary = cleanDeduplicateVocab(memoryStore.vocabulary);
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'WORD_STATUS_UPDATED', word: item, lastUpdated: memoryStore.lastUpdated, senderId });

      res.json({ success: true, item, total: memoryStore.vocabulary.length });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi lưu từ vựng lên máy chủ' });
    }
  });

  app.post('/api/vocabulary/batch-add', (req, res) => {
    try {
      const { items } = req.body;
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      if (!Array.isArray(items) || items.length === 0) {
        return res.json({ success: true, count: 0 });
      }
      if (!memoryStore.vocabulary) memoryStore.vocabulary = [];
      const cleaned = cleanDeduplicateVocab([...items, ...memoryStore.vocabulary]);
      memoryStore.vocabulary = cleaned;
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'WORDS_ADDED', words: items, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, count: items.length, total: memoryStore.vocabulary.length, lastUpdated: memoryStore.lastUpdated });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi thêm hàng loạt từ vựng' });
    }
  });

  const updateWordInMemory = (wordId: string, updates: any, senderId?: string) => {
    if (!memoryStore.vocabulary) memoryStore.vocabulary = [];
    const searchId = String(wordId || '').trim();
    const searchTu = String(updates?.tu || '').trim().toLowerCase();
    const searchLang = String(updates?.ngon_ngu || '').trim().toLowerCase();

    let idx = -1;
    if (searchId) {
      idx = memoryStore.vocabulary.findIndex((w) => w.word_id === searchId);
    }
    if (idx < 0 && searchTu) {
      idx = memoryStore.vocabulary.findIndex(
        (w) =>
          (w.tu || '').trim().toLowerCase() === searchTu &&
          (!searchLang || (w.ngon_ngu || '').trim().toLowerCase() === searchLang)
      );
    }

    if (idx >= 0) {
      memoryStore.vocabulary[idx] = {
        ...memoryStore.vocabulary[idx],
        ...updates,
      };
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      const updatedItem = memoryStore.vocabulary[idx];
      broadcastSync({ type: 'WORD_STATUS_UPDATED', word: updatedItem, lastUpdated: memoryStore.lastUpdated, senderId });
      return updatedItem;
    } else {
      // If word not yet registered, add it to CSDL
      const newItem = {
        word_id: searchId || `w_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        tu: updates.tu || '',
        nghia: updates.nghia || '',
        ngon_ngu: updates.ngon_ngu || 'en',
        retention_level: updates.retention_level || 'chua_danh_gia',
        is_starred: Boolean(updates.is_starred),
        is_added_today_flashcard: Boolean(updates.is_added_today_flashcard || updates.is_starred),
        added_to_today_flashcard_at: updates.added_to_today_flashcard_at || (updates.is_starred ? new Date().toISOString() : undefined),
        ...updates,
      };
      memoryStore.vocabulary.unshift(newItem);
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'WORD_STATUS_UPDATED', word: newItem, lastUpdated: memoryStore.lastUpdated, senderId });
      return newItem;
    }
  };

  app.put('/api/vocabulary/:id', (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      const senderId = (req.headers['x-client-id'] || updates?.senderId) as string | undefined;
      const updatedItem = updateWordInMemory(id, updates, senderId);
      res.json({ success: true, item: updatedItem, lastUpdated: memoryStore.lastUpdated });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi cập nhật từ vựng' });
    }
  });

  app.post('/api/vocabulary/status-update', (req, res) => {
    try {
      const updates = req.body || {};
      const wordId = updates.word_id || req.query.id;
      const senderId = (req.headers['x-client-id'] || updates?.senderId) as string | undefined;
      const updatedItem = updateWordInMemory(wordId, updates, senderId);
      res.json({ success: true, item: updatedItem, lastUpdated: memoryStore.lastUpdated });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi cập nhật trạng thái từ vựng' });
    }
  });

  app.delete('/api/vocabulary/:id', (req, res) => {
    try {
      const { id } = req.params;
      const senderId = (req.headers['x-client-id'] || req.query?.senderId) as string | undefined;
      if (!memoryStore.vocabulary) memoryStore.vocabulary = [];
      const before = memoryStore.vocabulary.length;
      memoryStore.vocabulary = memoryStore.vocabulary.filter((w) => w.word_id !== id);
      const deleted = before > memoryStore.vocabulary.length;
      if (deleted) {
        memoryStore.lastUpdated = new Date().toISOString();
        saveMemoryStore();
        broadcastSync({ type: 'WORDS_DELETED', wordIds: [id], lastUpdated: memoryStore.lastUpdated, senderId });
      }
      res.json({ success: true, deleted, total: memoryStore.vocabulary.length });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi xóa từ vựng trên máy chủ' });
    }
  });

  app.post('/api/vocabulary/batch-delete', (req, res) => {
    try {
      const { ids } = req.body;
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      if (!Array.isArray(ids)) return res.status(400).json({ error: 'Danh sách ID không hợp lệ' });
      const idSet = new Set(ids);
      if (!memoryStore.vocabulary) memoryStore.vocabulary = [];
      memoryStore.vocabulary = memoryStore.vocabulary.filter((w) => !idSet.has(w.word_id));
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'WORDS_DELETED', wordIds: ids, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, total: memoryStore.vocabulary.length });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi xóa hàng loạt từ vựng' });
    }
  });

  // 11. Direct Server REST APIs for Grammar
  app.get('/api/grammar', (req, res) => {
    try {
      const { lang } = req.query;
      let list = memoryStore.grammar || [];
      if (lang) {
        list = list.filter((g) => g.ngon_ngu === lang);
      }
      res.json({ success: true, grammar: list, total: list.length });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi đọc ngữ pháp từ máy chủ' });
    }
  });

  app.post('/api/grammar', (req, res) => {
    try {
      const item = req.body;
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      if (!item || !item.cau_truc) return res.status(400).json({ error: 'Thiếu cấu trúc ngữ pháp' });
      if (!item.grammar_id) {
        item.grammar_id = `g_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      }
      if (!memoryStore.grammar) memoryStore.grammar = [];
      memoryStore.grammar.unshift(item);
      memoryStore.grammar = cleanDeduplicateGrammar(memoryStore.grammar);
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'GRAMMAR_UPDATED', item, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, item });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi lưu ngữ pháp' });
    }
  });

  app.post('/api/grammar/batch-add', (req, res) => {
    try {
      const { items } = req.body;
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      if (!Array.isArray(items) || items.length === 0) {
        return res.json({ success: true, count: 0 });
      }
      if (!memoryStore.grammar) memoryStore.grammar = [];
      const cleaned = cleanDeduplicateGrammar([...items, ...memoryStore.grammar]);
      memoryStore.grammar = cleaned;
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'GRAMMAR_ADDED', items, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, count: items.length, total: memoryStore.grammar.length, lastUpdated: memoryStore.lastUpdated });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi thêm hàng loạt ngữ pháp' });
    }
  });

  app.put('/api/grammar/:id', (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;
      const senderId = (req.headers['x-client-id'] || updates?.senderId) as string | undefined;
      if (!memoryStore.grammar) memoryStore.grammar = [];
      const idx = memoryStore.grammar.findIndex((g) => g.grammar_id === id);
      if (idx >= 0) {
        memoryStore.grammar[idx] = { ...memoryStore.grammar[idx], ...updates };
        memoryStore.lastUpdated = new Date().toISOString();
        saveMemoryStore();
        broadcastSync({ type: 'GRAMMAR_UPDATED', item: memoryStore.grammar[idx], lastUpdated: memoryStore.lastUpdated, senderId });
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
      const { id } = req.params;
      const senderId = (req.headers['x-client-id'] || req.query?.senderId) as string | undefined;
      if (!memoryStore.grammar) memoryStore.grammar = [];
      memoryStore.grammar = memoryStore.grammar.filter((g) => g.grammar_id !== id);
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'GRAMMAR_DELETED', grammarIds: [id], lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, total: memoryStore.grammar.length });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi xóa ngữ pháp' });
    }
  });

  // 11.5. Direct Server REST APIs for Decks (Flashcard Decks Real-Time Sync)
  app.get('/api/decks', (req, res) => {
    try {
      res.json({ success: true, decks: memoryStore.decks || [] });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi đọc bộ từ' });
    }
  });

  app.post('/api/decks', (req, res) => {
    try {
      const deck = req.body;
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      if (!deck || !deck.ten_bo) return res.status(400).json({ error: 'Thiếu tên bộ thẻ' });
      if (!deck.deck_id) {
        deck.deck_id = `deck_${Date.now()}`;
      }
      if (!memoryStore.decks) memoryStore.decks = [];
      const idx = memoryStore.decks.findIndex((d: any) => d.deck_id === deck.deck_id);
      if (idx >= 0) {
        memoryStore.decks[idx] = { ...memoryStore.decks[idx], ...deck };
      } else {
        memoryStore.decks.unshift(deck);
      }
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'DECK_UPDATED', deck, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, deck });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi lưu bộ thẻ' });
    }
  });

  app.delete('/api/decks/:id', (req, res) => {
    try {
      const { id } = req.params;
      const senderId = (req.headers['x-client-id'] || req.query?.senderId) as string | undefined;
      if (!memoryStore.decks) memoryStore.decks = [];
      memoryStore.decks = memoryStore.decks.filter((d: any) => d.deck_id !== id);
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'DECK_DELETED', deckId: id, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, deckId: id });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi xóa bộ thẻ' });
    }
  });

  // 11.6. User Profile REST API (Points, Streak, Level sync across devices)
  app.put('/api/user', (req, res) => {
    try {
      const userUpdates = sanitizeUserProfile(req.body || {});
      const senderId = (req.headers['x-client-id'] || req.body?.senderId) as string | undefined;
      memoryStore.currentUser = sanitizeUserProfile({
        ...(memoryStore.currentUser || {}),
        ...userUpdates,
      });
      memoryStore.lastUpdated = new Date().toISOString();
      saveMemoryStore();
      broadcastSync({ type: 'USER_UPDATED', user: memoryStore.currentUser, lastUpdated: memoryStore.lastUpdated, senderId });
      res.json({ success: true, user: memoryStore.currentUser });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi cập nhật người dùng' });
    }
  });

  // 12. External SQL & Supabase Integration (Admin-only)
  app.get('/api/database/sql-schema', requireAdminAccess, (req, res) => {
    const schemaSql = `-- ==========================================
-- BẢNG TỪ VỰNG & NGỮ PHÁP (SUPABASE / POSTGRESQL)
-- ==========================================

CREATE TABLE IF NOT EXISTS vocabulary (
  word_id VARCHAR(100) PRIMARY KEY,
  tu VARCHAR(255) NOT NULL,
  nghia TEXT NOT NULL,
  phien_am VARCHAR(255),
  loai_tu VARCHAR(100),
  vi_du TEXT,
  vi_du_dich TEXT,
  nghia_tieng_han TEXT,
  nghia_tieng_anh TEXT,
  phien_am_tieng_han VARCHAR(255),
  audio_url TEXT,
  hinh_url TEXT,
  ngon_ngu VARCHAR(10) NOT NULL DEFAULT 'en',
  chu_de VARCHAR(100),
  cap_do VARCHAR(100),
  nguon_goc VARCHAR(255),
  srs_box INT DEFAULT 0,
  srs_next_review TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  srs_interval INT DEFAULT 0,
  srs_ease FLOAT DEFAULT 2.5,
  times_reviewed INT DEFAULT 0,
  times_correct INT DEFAULT 0,
  last_reviewed TIMESTAMP WITH TIME ZONE,
  user_id VARCHAR(100) DEFAULT 'user_1',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vocab_lang ON vocabulary(ngon_ngu);
CREATE INDEX IF NOT EXISTS idx_vocab_word ON vocabulary(tu);

CREATE TABLE IF NOT EXISTS grammar (
  grammar_id VARCHAR(100) PRIMARY KEY,
  cau_truc VARCHAR(255) NOT NULL,
  giai_thich TEXT NOT NULL,
  vi_du TEXT,
  vi_du_dich TEXT,
  ngon_ngu VARCHAR(10) NOT NULL DEFAULT 'en',
  cap_do VARCHAR(100),
  chu_de VARCHAR(100),
  luu_y TEXT,
  so_sanh TEXT,
  bai_tap JSONB,
  user_id VARCHAR(100) DEFAULT 'user_1',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_grammar_lang ON grammar(ngon_ngu);
`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(schemaSql);
  });

  app.post('/api/database/export-sql', requireAdminAccess, (req, res) => {
    try {
      const vocab = memoryStore.vocabulary || [];
      const grammar = memoryStore.grammar || [];

      let sql = `-- Polyglot Hub SQL Dump (${new Date().toISOString()})\n\n`;
      sql += `BEGIN;\n\n`;

      // Vocab inserts
      vocab.forEach((v) => {
        const escapeSql = (str: any) => (str ? `'${String(str).replace(/'/g, "''")}'` : 'NULL');
        const safeInt = (val: any) => {
          const n = Number(val);
          return Number.isFinite(n) ? Math.trunc(n) : 0;
        };
        sql += `INSERT INTO vocabulary (word_id, tu, nghia, phien_am, loai_tu, vi_du, vi_du_dich, nghia_tieng_han, nghia_tieng_anh, ngon_ngu, chu_de, cap_do, srs_box, times_reviewed, times_correct)
VALUES (${escapeSql(v.word_id)}, ${escapeSql(v.tu)}, ${escapeSql(v.nghia)}, ${escapeSql(v.phien_am)}, ${escapeSql(v.loai_tu)}, ${escapeSql(v.vi_du)}, ${escapeSql(v.vi_du_dich)}, ${escapeSql(v.nghia_tieng_han)}, ${escapeSql(v.nghia_tieng_anh)}, ${escapeSql(v.ngon_ngu)}, ${escapeSql(v.chu_de)}, ${escapeSql(v.cap_do)}, ${safeInt(v.srs_box)}, ${safeInt(v.times_reviewed)}, ${safeInt(v.times_correct)})
ON CONFLICT (word_id) DO UPDATE SET tu = EXCLUDED.tu, nghia = EXCLUDED.nghia, nghia_tieng_han = EXCLUDED.nghia_tieng_han, nghia_tieng_anh = EXCLUDED.nghia_tieng_anh;\n`;
      });

      // Grammar inserts
      grammar.forEach((g) => {
        const escapeSql = (str: any) => (str ? `'${String(str).replace(/'/g, "''")}'` : 'NULL');
        sql += `INSERT INTO grammar (grammar_id, cau_truc, giai_thich, vi_du, vi_du_dich, ngon_ngu, cap_do, chu_de, luu_y)
VALUES (${escapeSql(g.grammar_id)}, ${escapeSql(g.cau_truc)}, ${escapeSql(g.giai_thich || g.y_nghia)}, ${escapeSql(g.vi_du)}, ${escapeSql(g.vi_du_dich)}, ${escapeSql(g.ngon_ngu)}, ${escapeSql(g.cap_do)}, ${escapeSql(g.chu_de)}, ${escapeSql(g.luu_y)})
ON CONFLICT (grammar_id) DO UPDATE SET cau_truc = EXCLUDED.cau_truc, giai_thich = EXCLUDED.giai_thich;\n`;
      });

      sql += `\nCOMMIT;\n`;

      res.setHeader('Content-Type', 'application/sql; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="polyglot_hub_database_backup.sql"');
      res.send(sql);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || 'Lỗi xuất file SQL' });
    }
  });

  // Fallback for any other unmatched /api/* routes to prevent returning HTML
  app.use('/api/*', (req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
  });

  // Global JSON error fallback for API routes (e.g. malformed JSON or oversized payload)
  app.use('/api', (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('Unhandled API error in server.ts:', err);
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
    res.status(status).json({
      error: status === 413
        ? 'Dữ liệu gửi lên vượt quá dung lượng cho phép.'
        : status === 400
        ? 'Dữ liệu gửi lên không hợp lệ.'
        : 'Hệ thống máy chủ tạm thời gặp sự cố. Vui lòng thử lại sau ít giây!',
    });
  });

  // Vite middleware setup for development / static for production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    // __dirname is dist/ (after bundle)
    const distPath = __dirname;
    // Cache dài hạn cho file bundle đã hash của Vite (/assets/*) để tải lại trang gần như 0ms
    app.use(
      '/assets',
      express.static(path.join(distPath, 'assets'), {
        maxAge: '1y',
        immutable: true,
      })
    );
    app.use(express.static(distPath, { maxAge: '1h' }));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
