import React, { createContext, useContext, useState, useEffect, useRef, useMemo } from 'react';
import {
  UserProfile,
  VocabularyItem,
  VocabularyRetentionLevel,
  Deck,
  GrammarItem,
  ReviewSession,
  MockTestRecord,
  ListeningExercise,
  ProgressRecord,
  JournalEntry,
  NotificationItem,
  ChatConversation,
  LanguageCode,
  GoogleSheetsConfig,
} from '../types';
import {
  INITIAL_USERS,
  INITIAL_VOCABULARY,
  INITIAL_GRAMMAR,
  INITIAL_DECKS,
  INITIAL_LISTENING_EXERCISES,
} from '../data/seedData';
import { calculateNextSRS, RecallQuality } from '../services/srsEngine';
import { GoogleSheetsService, SheetsPayload } from '../services/googleSheetsService';
import { SupabaseService } from '../services/supabaseService';
import {
  cleanDeduplicateVocab,
  cleanDeduplicateGrammar,
  cleanDeduplicateDecks,
  normalizeGrammarKey,
} from '../utils/deduplicate';
import { idbGet, idbSet, idbClear } from '../utils/idbStorage';

interface AppContextType {
  currentUser: UserProfile;
  currentLanguage: LanguageCode;
  setCurrentLanguage: (lang: LanguageCode) => void;
  setLanguage: (lang: LanguageCode) => void;
  updateUser: (user: Partial<UserProfile>) => void;

  vocabulary: VocabularyItem[];
  currentLangVocabulary: VocabularyItem[];
  addVocabulary: (item: Partial<VocabularyItem>) => VocabularyItem;
  updateVocabulary: (item: VocabularyItem) => void;
  deleteVocabulary: (wordId: string) => void;
  batchDeleteVocabulary: (wordIds: string[]) => Promise<number>;
  cleanAllDuplicates: (language?: LanguageCode) => Promise<{ success: boolean; deletedCount: number; message: string }>;
  batchAddVocabulary: (items: Partial<VocabularyItem>[]) => number;
  recordSRSRating: (wordId: string, rating: RecallQuality) => void;
  toggleTodayFlashcard: (itemOrId: string | Partial<VocabularyItem>) => VocabularyItem | null;
  updateRetentionLevel: (wordId: string, level: VocabularyRetentionLevel) => void;
  resetAllRetentionToUnrated: (language?: LanguageCode) => void;

  decks: Deck[];
  currentLangDecks: Deck[];
  addDeck: (deck: Partial<Deck>) => Deck;
  updateDeck: (deck: Deck) => void;
  deleteDeck: (deckId: string) => void;

  grammar: GrammarItem[];
  currentLangGrammar: GrammarItem[];
  addGrammar: (item: Partial<GrammarItem>) => GrammarItem;
  updateGrammar: (item: GrammarItem) => void;
  deleteGrammar: (grammarId: string) => void;
  batchDeleteGrammar: (grammarIds: string[]) => Promise<number>;
  cleanAllDuplicateGrammar: (language?: LanguageCode) => Promise<{ success: boolean; deletedCount: number; message: string }>;
  batchAddGrammar: (items: Partial<GrammarItem>[]) => number;

  reviewSessions: ReviewSession[];
  addReviewSession: (session: Omit<ReviewSession, 'session_id'>) => void;

  mockTests: MockTestRecord[];
  addMockTestRecord: (test: MockTestRecord) => void;

  listeningExercises: ListeningExercise[];
  currentLangListening: ListeningExercise[];
  addListeningExercise: (ex: ListeningExercise) => void;

  progressLogs: ProgressRecord[];
  addStudyTime: (minutes: number, score?: number) => void;

  journalEntries: JournalEntry[];
  addJournalEntry: (entry: Omit<JournalEntry, 'entry_id' | 'created_at'>) => JournalEntry;

  notifications: NotificationItem[];
  addNotification: (noti: Omit<NotificationItem, 'noti_id'>) => void;
  markNotificationRead: (notiId: string) => void;

  chatHistory: ChatConversation[];
  saveChatConversation: (conv: ChatConversation) => void;
  deleteChatConversation: (chatId: string) => void;
  clearChatHistory: () => void;

  sheetsConfig: GoogleSheetsConfig;
  updateSheetsConfig: (config: Partial<GoogleSheetsConfig>) => void;
  syncGoogleSheets: () => Promise<{ success: boolean; message: string }>;
  pullGoogleSheets: () => Promise<{ success: boolean; message: string }>;
  isSyncing: boolean;

  // Supabase Database Cloud Sync
  exportToSupabase: () => Promise<{ success: boolean; message: string }>;
  importFromSupabase: () => Promise<{ success: boolean; message: string }>;

  // Cloud Cross-Device & Cross-Browser Sync (Safari, PWA, Chrome, Mobile)
  syncWithCloudServer: () => Promise<{ success: boolean; message: string }>;
  clearAllData: () => Promise<{ success: boolean; message: string }>;
  isCloudSyncing: boolean;
  lastCloudSyncedAt: string;
  isRealtimeConnected: boolean;
  realtimeLastSyncTime: string;
  realtimeSyncNotice: string | null;

  activeNav: string;
  setActiveNav: (nav: string) => void;
  selectedDeckId: string | null;
  setSelectedDeckId: (id: string | null) => void;
  selectedGameMode: string | null;
  setSelectedGameMode: (mode: string | null) => void;
  selectedLevelFilter: string | null;
  setSelectedLevelFilter: (lvl: string | null) => void;
  pendingGameFilters: {
    mode?: string;
    deckId?: string;
    limit?: string;
    topic?: string;
    lesson?: string;
    status?: string;
  } | null;
  setPendingGameFilters: (filters: {
    mode?: string;
    deckId?: string;
    limit?: string;
    topic?: string;
    lesson?: string;
    status?: string;
  } | null) => void;
  pendingVocabFilters: {
    level?: string;
    search?: string;
    topic?: string;
    limit?: string;
  } | null;
  setPendingVocabFilters: (filters: {
    level?: string;
    search?: string;
    topic?: string;
    limit?: string;
  } | null) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

const LOCAL_STORAGE_PREFIX = 'polyglot_hub_v1_';

// Keys that are heavy collections (>100KB - 10MB) stored in IndexedDB
const IDB_KEYS = new Set([
  'vocabulary',
  'grammar',
  'decks',
  'review_sessions',
  'mock_tests',
  'listening',
  'progress_logs',
  'journal',
  'notifications',
  'chat_history',
]);

function loadFromStorage<T>(key: string, fallback: T): T {
  try {
    const item = localStorage.getItem(LOCAL_STORAGE_PREFIX + key);
    return item ? JSON.parse(item) : fallback;
  } catch (e) {
    return fallback;
  }
}

const idbWriteTimers = new Map<string, ReturnType<typeof setTimeout>>();

function saveToStorage<T>(key: string, value: T): void {
  // 1. Debounced persist to IndexedDB for large datasets (tránh ghi tràn ngập IDB khi state đổi liên tục)
  if (IDB_KEYS.has(key)) {
    const existingTimer = idbWriteTimers.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    idbWriteTimers.set(
      key,
      setTimeout(() => {
        idbWriteTimers.delete(key);
        idbSet(key, value).catch(() => {});
      }, 350)
    );
  }

  // 2. Safely persist to localStorage for metadata; skip large collections to avoid QuotaExceededError
  try {
    if (IDB_KEYS.has(key)) {
      // Clean up localStorage to free up quota
      localStorage.removeItem(LOCAL_STORAGE_PREFIX + key);
    } else {
      localStorage.setItem(LOCAL_STORAGE_PREFIX + key, JSON.stringify(value));
    }
  } catch (e) {
    // Quota exceeded: silently ignore to prevent crash
  }
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const hasInitialServerSyncedRef = useRef<boolean>(false);
  const isApplyingServerStoreRef = useRef<boolean>(false);
  const lastSupabasePullRef = useRef<number>(0);
  const syncChannelRef = useRef<BroadcastChannel | null>(null);

  // Stable unique Client ID for this browser tab/session (prevents ping-pong echo loops)
  const tabClientIdRef = useRef<string>(
    typeof window !== 'undefined'
      ? (() => {
          let cid = '';
          try {
            cid = sessionStorage.getItem('polyglot_tab_client_id') || '';
          } catch {}
          if (!cid) {
            cid = 'client_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 8);
            try {
              sessionStorage.setItem('polyglot_tab_client_id', cid);
            } catch {}
          }
          return cid;
        })()
      : 'server_client'
  );

  const [isRealtimeConnected, setIsRealtimeConnected] = useState<boolean>(false);
  const [realtimeLastSyncTime, setRealtimeLastSyncTime] = useState<string>('');
  const [realtimeSyncNotice, setRealtimeSyncNotice] = useState<string | null>(null);
  const syncNoticeTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const flashSyncNotice = (msg: string) => {
    setRealtimeSyncNotice(msg);
    if (syncNoticeTimeoutRef.current) clearTimeout(syncNoticeTimeoutRef.current);
    syncNoticeTimeoutRef.current = setTimeout(() => {
      setRealtimeSyncNotice(null);
    }, 3500);
  };

  // Helper with AbortController timeout & automatic X-Client-Id header to prevent echo loops
  const safeFetchWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = 15000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = new Headers(options.headers || {});
      if (!headers.has('X-Client-Id')) {
        headers.set('X-Client-Id', tabClientIdRef.current);
      }
      const res = await fetch(url, { ...options, headers, signal: controller.signal });
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  // 1. Cross-tab real-time synchronization via BroadcastChannel (Same Browser)
  useEffect(() => {
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        syncChannelRef.current = new BroadcastChannel('polyglot_cloud_sync');
        syncChannelRef.current.onmessage = (event) => {
          if (!event.data) return;
          if (event.data.senderId && event.data.senderId === tabClientIdRef.current) return;

          if (event.data?.type === 'WORD_STATUS_UPDATED' && event.data.word) {
            const updatedWord: VocabularyItem = event.data.word;
            setVocabulary((prev) => {
              const idx = prev.findIndex(
                (w) =>
                  w.word_id === updatedWord.word_id ||
                  ((w.tu || '').trim().toLowerCase() === (updatedWord.tu || '').trim().toLowerCase() &&
                    w.ngon_ngu === updatedWord.ngon_ngu)
              );
              if (idx >= 0) {
                const nextList = [...prev];
                nextList[idx] = { ...nextList[idx], ...updatedWord };
                idbSet('vocabulary', nextList).catch(() => {});
                return nextList;
              } else {
                const nextList = [updatedWord, ...prev];
                idbSet('vocabulary', nextList).catch(() => {});
                return nextList;
              }
            });
            flashSyncNotice(`⚡ Đồng bộ từ vựng: "${updatedWord.tu}"`);
          } else if (event.data?.type === 'CLOUD_SYNC_UPDATED') {
            syncWithCloudServer(true);
          }
        };
      }
    } catch (e) {
      // Ignore if not supported in environment
    }
    return () => {
      try {
        syncChannelRef.current?.close();
      } catch (e) {}
    };
  }, []);

  // 2. Real-Time Cross-Browser Database Push via Server-Sent Events (SSE) with Auto-Reconnect & Granular Merging
  useEffect(() => {
    let es: EventSource | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let isDisposed = false;
    let failCount = 0;

    const connectSSE = () => {
      if (isDisposed || failCount >= 2) return;
      // Disable SSE when deployed on Vercel or remote hosting where persistent SSE is not supported
      if (typeof window !== 'undefined' && !['localhost', '127.0.0.1'].includes(window.location.hostname)) {
        return;
      }
      try {
        es = new EventSource('/api/sync/stream');

        es.onopen = () => {
          setIsRealtimeConnected(true);
          failCount = 0;
        };

        es.onmessage = (event) => {
          try {
            if (!event.data || event.data.startsWith(':')) return; // keepalive comment
            const data = JSON.parse(event.data);

            if (data.type === 'CONNECTED') {
              setIsRealtimeConnected(true);
              return;
            }

            // If message came from this exact tab, ignore echo so UI never stutters
            if (data.senderId && data.senderId === tabClientIdRef.current) {
              return;
            }

            const nowStr = new Date().toLocaleTimeString('vi-VN');
            setRealtimeLastSyncTime(nowStr);

            if (data.type === 'WORD_STATUS_UPDATED' && data.word) {
              const updatedWord: VocabularyItem = data.word;
              setVocabulary((prev) => {
                const idx = prev.findIndex(
                  (w) =>
                    w.word_id === updatedWord.word_id ||
                    ((w.tu || '').trim().toLowerCase() === (updatedWord.tu || '').trim().toLowerCase() &&
                      w.ngon_ngu === updatedWord.ngon_ngu)
                );
                if (idx >= 0) {
                  const nextList = [...prev];
                  nextList[idx] = { ...nextList[idx], ...updatedWord };
                  idbSet('vocabulary', nextList).catch(() => {});
                  return nextList;
                } else {
                  const nextList = [updatedWord, ...prev];
                  idbSet('vocabulary', nextList).catch(() => {});
                  return nextList;
                }
              });
              flashSyncNotice(`⚡ Đã đồng bộ từ vựng: "${updatedWord.tu}"`);
            } else if (data.type === 'WORDS_ADDED' && Array.isArray(data.words) && data.words.length > 0) {
              const newWords: VocabularyItem[] = data.words;
              setVocabulary((prev) => {
                const merged = cleanDeduplicateVocab([...newWords, ...prev]);
                idbSet('vocabulary', merged).catch(() => {});
                return merged;
              });
              flashSyncNotice(`⚡ Đã đồng bộ thêm ${newWords.length} từ vựng mới`);
            } else if (data.type === 'WORDS_DELETED' && Array.isArray(data.wordIds) && data.wordIds.length > 0) {
              const idSet = new Set(data.wordIds);
              setVocabulary((prev) => {
                const filtered = prev.filter((w) => !idSet.has(w.word_id));
                idbSet('vocabulary', filtered).catch(() => {});
                return filtered;
              });
              flashSyncNotice(`⚡ Đã đồng bộ xóa ${data.wordIds.length} từ vựng`);
            } else if (data.type === 'GRAMMAR_UPDATED' && data.item) {
              const updatedItem: GrammarItem = data.item;
              setGrammar((prev) => {
                const idx = prev.findIndex((g) => g.grammar_id === updatedItem.grammar_id);
                if (idx >= 0) {
                  const nextList = [...prev];
                  nextList[idx] = { ...nextList[idx], ...updatedItem };
                  idbSet('grammar', nextList).catch(() => {});
                  return nextList;
                } else {
                  const nextList = [updatedItem, ...prev];
                  idbSet('grammar', nextList).catch(() => {});
                  return nextList;
                }
              });
              flashSyncNotice(`⚡ Đã đồng bộ ngữ pháp: "${updatedItem.cau_truc}"`);
            } else if (data.type === 'GRAMMAR_ADDED' && Array.isArray(data.items) && data.items.length > 0) {
              const newItems: GrammarItem[] = data.items;
              setGrammar((prev) => {
                const merged = cleanDeduplicateGrammar([...newItems, ...prev]);
                idbSet('grammar', merged).catch(() => {});
                return merged;
              });
              flashSyncNotice(`⚡ Đã đồng bộ thêm ${newItems.length} cấu trúc ngữ pháp`);
            } else if (data.type === 'GRAMMAR_DELETED' && Array.isArray(data.grammarIds) && data.grammarIds.length > 0) {
              const idSet = new Set(data.grammarIds);
              setGrammar((prev) => {
                const filtered = prev.filter((g) => !idSet.has(g.grammar_id));
                idbSet('grammar', filtered).catch(() => {});
                return filtered;
              });
              flashSyncNotice(`⚡ Đã đồng bộ xóa ${data.grammarIds.length} mục ngữ pháp`);
            } else if (data.type === 'DECK_UPDATED' && data.deck) {
              const updatedDeck: Deck = data.deck;
              setDecks((prev) => {
                const idx = prev.findIndex((d) => d.deck_id === updatedDeck.deck_id);
                if (idx >= 0) {
                  const nextList = [...prev];
                  nextList[idx] = { ...nextList[idx], ...updatedDeck };
                  idbSet('decks', nextList).catch(() => {});
                  return nextList;
                } else {
                  const nextList = [updatedDeck, ...prev];
                  idbSet('decks', nextList).catch(() => {});
                  return nextList;
                }
              });
              flashSyncNotice(`⚡ Đã đồng bộ bộ thẻ: "${updatedDeck.ten_bo}"`);
            } else if (data.type === 'DECK_DELETED' && data.deckId) {
              setDecks((prev) => {
                const filtered = prev.filter((d) => d.deck_id !== data.deckId);
                idbSet('decks', filtered).catch(() => {});
                return filtered;
              });
            } else if (data.type === 'USER_UPDATED' && data.user) {
              setCurrentUser((prev) => ({ ...prev, ...data.user }));
            } else if (data.type === 'RETENTION_RESET') {
              setVocabulary((prev) => {
                const updated = prev.map((w) => {
                  if (!data.lang || w.ngon_ngu === data.lang) {
                    return {
                      ...w,
                      retention_level: 'chua_danh_gia' as VocabularyRetentionLevel,
                      srs_box: 0,
                      srs_interval: 0,
                      times_reviewed: 0,
                      times_correct: 0,
                      last_reviewed: null,
                    };
                  }
                  return w;
                });
                idbSet('vocabulary', updated).catch(() => {});
                return updated;
              });
              flashSyncNotice('⚡ Đã đặt lại trạng thái ghi nhớ từ thiết bị khác');
            } else if (data.type === 'STORE_UPDATED') {
              syncWithCloudServer(true);
            } else if (data.type === 'STORE_CLEARED') {
              syncWithCloudServer(true);
            }
          } catch (e) {}
        };

        es.onerror = () => {
          setIsRealtimeConnected(false);
          failCount++;
          try {
            es?.close();
          } catch (e) {}
          if (!isDisposed && failCount < 2) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              connectSSE();
            }, 6000);
          }
        };
      } catch (e) {
        setIsRealtimeConnected(false);
      }
    };

    connectSSE();

    return () => {
      isDisposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        es?.close();
      } catch (e) {}
    };
  }, []);

  // Initialize large datasets from IndexedDB on startup
  useEffect(() => {
    let isMounted = true;
    const hydrateFromIDB = async () => {
      try {
        const [cachedVocab, cachedGrammar, cachedDecks, cachedReviews, cachedTests, cachedListening, cachedLogs, cachedJournal, cachedNotis, cachedChats] = await Promise.all([
          idbGet<VocabularyItem[]>('vocabulary', []),
          idbGet<GrammarItem[]>('grammar', []),
          idbGet<Deck[]>('decks', []),
          idbGet<ReviewSession[]>('review_sessions', []),
          idbGet<MockTestRecord[]>('mock_tests', []),
          idbGet<ListeningExercise[]>('listening', []),
          idbGet<ProgressRecord[]>('progress_logs', []),
          idbGet<JournalEntry[]>('journal', []),
          idbGet<NotificationItem[]>('notifications', []),
          idbGet<ChatConversation[]>('chat_history', []),
        ]);

        if (isMounted && !hasInitialServerSyncedRef.current) {
          if (cachedVocab && cachedVocab.length > 0) {
            const mergedVocab = cleanDeduplicateVocab([...INITIAL_VOCABULARY, ...cachedVocab]);
            setVocabulary(mergedVocab.map((v) => ({
              ...v,
              retention_level: v.retention_level || 'chua_danh_gia',
            })));
          }
          const mergedGrammar = cleanDeduplicateGrammar([...INITIAL_GRAMMAR, ...(cachedGrammar || [])]);
          setGrammar(mergedGrammar);
          if (cachedDecks && cachedDecks.length > 0) {
            setDecks(cleanDeduplicateDecks([...INITIAL_DECKS, ...cachedDecks]));
          }
          if (cachedReviews && cachedReviews.length > 0) setReviewSessions(cachedReviews);
          if (cachedTests && cachedTests.length > 0) setMockTests(cachedTests);
          if (cachedListening && cachedListening.length > 0) setListeningExercises(cachedListening);
          if (cachedLogs && cachedLogs.length > 0) setProgressLogs(cachedLogs);
          if (cachedJournal && cachedJournal.length > 0) setJournalEntries(cachedJournal);
          if (cachedNotis && cachedNotis.length > 0) setNotifications(cachedNotis);
          if (cachedChats && cachedChats.length > 0) setChatHistory(cachedChats);
        }
      } catch (err) {
        console.warn('Could not read from IndexedDB, falling back to memory/server:', err);
      }
    };
    hydrateFromIDB();
    return () => {
      isMounted = false;
    };
  }, []);

  const [currentUser, setCurrentUser] = useState<UserProfile>(() =>
    loadFromStorage('current_user', {
      user_id: 'user_1',
      ten: 'Học viên mới',
      avatar: '🎓',
      ngon_ngu_hoc: 'en',
      cap_do: {
        en: 'A1 - Sơ cấp',
        ko: 'TOPIK 1 (Sơ cấp 1)',
        zh: 'HSK 1',
      },
      muc_tieu: {
        en: 'Học từ vựng và kết nối Google Sheets',
        ko: 'Học tiếng Hàn hiệu quả',
        zh: 'Học tiếng Trung thực chiến',
      },
      pin_hash: '1234',
      ngay_tham_gia: new Date().toISOString().split('T')[0],
      daily_target_minutes: 20,
      streak: 0,
      last_active_date: new Date().toISOString().split('T')[0],
      total_points: 0,
    })
  );
  const [currentLanguage, setCurrentLanguage] = useState<LanguageCode>(() =>
    loadFromStorage('current_lang', 'en')
  );

  const [vocabulary, setVocabulary] = useState<VocabularyItem[]>(() => {
    const loaded = loadFromStorage<VocabularyItem[]>('vocabulary', []);
    const sourceList = [...INITIAL_VOCABULARY, ...loaded];
    const cleaned = cleanDeduplicateVocab(sourceList);
    return cleaned.map((v, idx) => ({
      ...v,
      bai_hoc: v.bai_hoc || `Bài ${Math.floor(idx / 10) + 1}`,
      retention_level: v.retention_level || 'chua_danh_gia',
    }));
  });

  // Keep vocabulary synced with CSDL database without wiping user retention ratings
  const [decks, setDecks] = useState<Deck[]>(() =>
    cleanDeduplicateDecks([...INITIAL_DECKS, ...loadFromStorage('decks', [])])
  );
  const [grammar, setGrammar] = useState<GrammarItem[]>(() => {
    const loaded = loadFromStorage<GrammarItem[]>('grammar', []);
    const combined = [...INITIAL_GRAMMAR, ...loaded];
    const cleaned = cleanDeduplicateGrammar(combined);
    return cleaned.map((g) => {
      let bai = g.bai_hoc;
      if (!bai && g.tags) {
        const found = g.tags.find((t) => /^Bài\s*\d+/i.test(t));
        if (found) bai = found;
      }
      return {
        ...g,
        bai_hoc: bai || 'Bài 1',
      };
    });
  });
  const [reviewSessions, setReviewSessions] = useState<ReviewSession[]>(() =>
    loadFromStorage('review_sessions', [])
  );
  const [mockTests, setMockTests] = useState<MockTestRecord[]>(() =>
    loadFromStorage('mock_tests', [])
  );
  const [listeningExercises, setListeningExercises] = useState<ListeningExercise[]>(() =>
    loadFromStorage('listening', [])
  );
  const [progressLogs, setProgressLogs] = useState<ProgressRecord[]>(() =>
    loadFromStorage('progress_logs', [])
  );
  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>(() =>
    loadFromStorage('journal', [])
  );
  const [notifications, setNotifications] = useState<NotificationItem[]>(() =>
    loadFromStorage('notifications', [])
  );
  const [chatHistory, setChatHistory] = useState<ChatConversation[]>(() =>
    loadFromStorage('chat_history', [])
  );
  const [sheetsConfig, setSheetsConfig] = useState<GoogleSheetsConfig>(() =>
    loadFromStorage('sheets_config', {
      scriptUrl: '',
      spreadsheetUrlOrId: '',
      spreadsheetId: '',
      autoSync: false,
      syncIntervalHours: 24,
      lastSyncedAt: '',
    })
  );

  const [activeNav, setActiveNav] = useState<string>('dashboard');
  const [selectedDeckId, setSelectedDeckId] = useState<string | null>(null);
  const [selectedGameMode, setSelectedGameMode] = useState<string | null>(null);
  const [selectedLevelFilter, setSelectedLevelFilter] = useState<string | null>(null);
  const [pendingGameFilters, setPendingGameFilters] = useState<any | null>(null);
  const [pendingVocabFilters, setPendingVocabFilters] = useState<any | null>(null);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);

  // Cross-tab synchronization via storage event listener
  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (!e.key || !e.key.startsWith(LOCAL_STORAGE_PREFIX)) return;
      const key = e.key.replace(LOCAL_STORAGE_PREFIX, '');
      try {
        if (!e.newValue) return;
        const parsed = JSON.parse(e.newValue);
        if (key === 'vocabulary') setVocabulary(parsed);
        else if (key === 'decks') setDecks(parsed);
        else if (key === 'grammar') setGrammar(parsed);
        else if (key === 'review_sessions') setReviewSessions(parsed);
        else if (key === 'mock_tests') setMockTests(parsed);
        else if (key === 'listening') setListeningExercises(parsed);
        else if (key === 'progress_logs') setProgressLogs(parsed);
        else if (key === 'journal') setJournalEntries(parsed);
        else if (key === 'notifications') setNotifications(parsed);
        else if (key === 'chat_history') setChatHistory(parsed);
        else if (key === 'current_user') setCurrentUser(parsed);
        else if (key === 'current_lang') setCurrentLanguage(parsed);
        else if (key === 'sheets_config') setSheetsConfig(parsed);
      } catch (err) {
        console.error('Error syncing storage across tabs:', err);
      }
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  // Sync to local storage
  useEffect(() => saveToStorage('current_user', currentUser), [currentUser]);
  useEffect(() => saveToStorage('current_lang', currentLanguage), [currentLanguage]);
  useEffect(() => saveToStorage('vocabulary', vocabulary), [vocabulary]);
  useEffect(() => saveToStorage('decks', decks), [decks]);
  useEffect(() => saveToStorage('grammar', grammar), [grammar]);
  useEffect(() => saveToStorage('review_sessions', reviewSessions), [reviewSessions]);
  useEffect(() => saveToStorage('mock_tests', mockTests), [mockTests]);
  useEffect(() => saveToStorage('listening', listeningExercises), [listeningExercises]);
  useEffect(() => saveToStorage('progress_logs', progressLogs), [progressLogs]);
  useEffect(() => saveToStorage('journal', journalEntries), [journalEntries]);
  useEffect(() => saveToStorage('notifications', notifications), [notifications]);
  useEffect(() => saveToStorage('chat_history', chatHistory), [chatHistory]);
  useEffect(() => saveToStorage('sheets_config', sheetsConfig), [sheetsConfig]);

  // Language filtered items (memoized để giữ nguyên reference, tránh render lại toàn bộ component con)
  const currentLangVocabulary = useMemo(
    () => vocabulary.filter((w) => w.ngon_ngu === currentLanguage),
    [vocabulary, currentLanguage]
  );
  const currentLangDecks = useMemo(
    () => decks.filter((d) => d.ngon_ngu === currentLanguage),
    [decks, currentLanguage]
  );
  const currentLangGrammar = useMemo(
    () => grammar.filter((g) => g.ngon_ngu === currentLanguage),
    [grammar, currentLanguage]
  );
  const currentLangListening = useMemo(
    () => listeningExercises.filter((l) => l.ngon_ngu === currentLanguage),
    [listeningExercises, currentLanguage]
  );

  const updateUser = (updatedProps: Partial<UserProfile>) => {
    setCurrentUser((prev) => {
      const nextUser = { ...prev, ...updatedProps };
      if (SupabaseService.isConfigured()) {
        SupabaseService.saveUserProfile(nextUser).catch(() => {});
      }
      return nextUser;
    });
    safeFetchWithTimeout(
      '/api/user',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updatedProps),
      },
      5000
    ).catch(() => {});
  };

  // Vocabulary Operations
  const resolveWordLanguage = (tu: string, explicitLang?: LanguageCode): LanguageCode => {
    if (/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/.test(tu || '')) return 'ko';
    if (/[\u4E00-\u9FFF]/.test(tu || '')) return 'zh';
    if (explicitLang) return explicitLang;
    return currentLanguage;
  };

  const addVocabulary = (item: Partial<VocabularyItem>): VocabularyItem => {
    const wordLang = resolveWordLanguage(item.tu || '', item.ngon_ngu);
    const newWord: VocabularyItem = {
      word_id: `w_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
      tu: item.tu || '',
      nghia: item.nghia || '',
      phien_am: item.phien_am || '',
      loai_tu: item.loai_tu || 'Từ vựng',
      vi_du: item.vi_du || '',
      vi_du_dich: item.vi_du_dich || '',
      nghia_tieng_han: item.nghia_tieng_han || '',
      nghia_tieng_anh: item.nghia_tieng_anh || '',
      phien_am_tieng_han: item.phien_am_tieng_han || '',
      audio_url: item.audio_url,
      hinh_url: item.hinh_url,
      ngon_ngu: wordLang,
      chu_de: item.chu_de || 'Tổng hợp',
      cap_do: item.cap_do || 'Cơ bản',
      bai_hoc: item.bai_hoc || 'Bài 1',
      nguon_goc: item.nguon_goc || 'Tự thêm',
      retention_level: item.retention_level || 'chua_danh_gia',
      is_added_today_flashcard: Boolean(item.is_added_today_flashcard || item.is_starred),
      is_starred: Boolean(item.is_starred || item.is_added_today_flashcard),
      added_to_today_flashcard_at: item.added_to_today_flashcard_at || ((item.is_added_today_flashcard || item.is_starred) ? new Date().toISOString() : undefined),
      srs_box: 0,
      srs_next_review: new Date().toISOString(),
      srs_interval: 0,
      srs_ease: 2.5,
      times_reviewed: 0,
      times_correct: 0,
      user_id: currentUser.user_id,
      created_at: new Date().toISOString().split('T')[0],
    };

    setVocabulary((prev) => {
      const nextList = [newWord, ...prev];
      idbSet('vocabulary', nextList).catch(() => {});
      return nextList;
    });

    // 1. Immediately persist to CSDL Cloud Server Database
    safeFetchWithTimeout(
      '/api/vocabulary',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newWord),
      },
      5000
    )
      .then(async (res) => {
        if (res.ok) {
          const json = await res.json().catch(() => ({}));
          if (json.lastUpdated) {
            lastServerTimestampRef.current = json.lastUpdated;
          }
        }
      })
      .catch((err) => {
        console.warn('Lỗi ghi từ vựng mới vào CSDL máy chủ:', err);
      });

    // 2. Broadcast immediately across open tabs
    try {
      syncChannelRef.current?.postMessage({ type: 'WORD_STATUS_UPDATED', word: newWord });
    } catch (e) {}

    // 3. Persist immediately to Supabase Cloud if configured
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveVocabulary(newWord).catch((err) => {
        console.warn('Lỗi lưu từ vựng vào Supabase:', err);
      });
    }

    // Give points
    updateUser({ total_points: (currentUser.total_points || 0) + 10 });
    return newWord;
  };

  const updateVocabulary = (item: VocabularyItem) => {
    setVocabulary((prev) => {
      const updated = prev.map((w) => (w.word_id === item.word_id ? item : w));
      idbSet('vocabulary', updated).catch(() => {});
      return updated;
    });

    // 1. Immediately persist to CSDL Cloud Server Database (toàn bộ hệ thống)
    safeFetchWithTimeout(
      `/api/vocabulary/${encodeURIComponent(item.word_id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
      },
      5000
    )
      .then(async (res) => {
        if (res.ok) {
          const json = await res.json().catch(() => ({}));
          if (json.lastUpdated) {
            lastServerTimestampRef.current = json.lastUpdated;
          }
        }
      })
      .catch((err) => {
        console.warn('Lỗi ghi cập nhật từ vựng vào CSDL máy chủ:', err);
      });

    // 2. Broadcast immediately across open tabs in same browser
    try {
      syncChannelRef.current?.postMessage({ type: 'WORD_STATUS_UPDATED', word: item });
    } catch (e) {}

    // 3. Immediately persist to Supabase Cloud if configured
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveVocabulary(item).catch((err) => {
        console.warn('Lỗi cập nhật từ vựng vào Supabase:', err);
      });
    }
  };

  const batchDeleteVocabulary = async (wordIds: string[]): Promise<number> => {
    if (!wordIds || wordIds.length === 0) return 0;
    const idsSet = new Set(wordIds);

    // 1. Immediately update React state and IndexedDB storage
    setVocabulary((prev) => {
      const filtered = prev.filter((w) => !idsSet.has(w.word_id));
      idbSet('vocabulary', filtered).catch(() => {});
      return filtered;
    });

    // 2. Immediately delete from local server memory store & disk
    try {
      await safeFetchWithTimeout(
        '/api/sync/delete-words',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ wordIds }),
        },
        5000
      );
    } catch (e) {
      console.warn('Không thể gửi yêu cầu xóa từ vựng lên máy chủ:', e);
    }

    // 3. Immediately delete from Supabase Cloud
    try {
      await SupabaseService.deleteVocabulary(wordIds);
    } catch (e) {
      console.warn('Lỗi khi xóa từ vựng khỏi Supabase Cloud:', e);
    }

    return wordIds.length;
  };

  const deleteVocabulary = (wordId: string) => {
    batchDeleteVocabulary([wordId]).catch((e) => {
      console.error('Lỗi khi xóa từ vựng:', e);
    });
  };

  const cleanAllDuplicates = async (
    lang?: LanguageCode
  ): Promise<{ success: boolean; deletedCount: number; message: string }> => {
    const targetLang = lang || currentLanguage;
    const map = new Map<string, VocabularyItem[]>();
    const listToCheck = vocabulary.filter((w) => !lang || w.ngon_ngu === targetLang);

    listToCheck.forEach((item) => {
      const langKey = (item.ngon_ngu || 'ko').trim().toLowerCase();
      const wordKey = (item.tu || '').trim().toLowerCase();
      if (!wordKey) return;
      const key = `${langKey}:${wordKey}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    });

    const idsToDelete: string[] = [];
    map.forEach((items) => {
      if (items.length > 1) {
        // Sort items: keep best copy
        // 1. Highest SRS box
        // 2. Highest times reviewed
        // 3. Newest created_at or word_id
        const sorted = [...items].sort((a, b) => {
          if ((b.srs_box || 0) !== (a.srs_box || 0)) {
            return (b.srs_box || 0) - (a.srs_box || 0);
          }
          if ((b.times_reviewed || 0) !== (a.times_reviewed || 0)) {
            return (b.times_reviewed || 0) - (a.times_reviewed || 0);
          }
          const timeA = new Date(a.created_at || 0).getTime();
          const timeB = new Date(b.created_at || 0).getTime();
          if (timeA !== timeB) return timeB - timeA;
          return (b.word_id || '').localeCompare(a.word_id || '');
        });

        // Keep item at index 0, mark all other duplicate copies for deletion
        for (let i = 1; i < sorted.length; i++) {
          idsToDelete.push(sorted[i].word_id);
        }
      }
    });

    if (idsToDelete.length > 0) {
      await batchDeleteVocabulary(idsToDelete);
    }

    // Also run cleanDeduplicateVocab to repair any repeating concatenated meanings in remaining items
    setVocabulary((prev) => {
      const sanitized = cleanDeduplicateVocab(prev);
      idbSet('vocabulary', sanitized).catch(() => {});
      return sanitized;
    });

    return {
      success: true,
      deletedCount: idsToDelete.length,
      message: idsToDelete.length > 0
        ? `Đã dọn dẹp và xóa sạch thành công ${idsToDelete.length} từ vựng trùng lặp!`
        : 'Đã chuẩn hóa và làm sạch tất cả nghĩa từ vựng!',
    };
  };

  const batchAddVocabulary = (items: Partial<VocabularyItem>[]): number => {
    let count = 0;
    const newItems: VocabularyItem[] = [];

    items.forEach((item) => {
      if (!item.tu || !item.nghia) return;
      const wordLang = resolveWordLanguage(item.tu.trim(), item.ngon_ngu);
      newItems.push({
        word_id: `w_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        tu: item.tu.trim(),
        nghia: item.nghia.trim(),
        phien_am: item.phien_am || '',
        loai_tu: item.loai_tu || 'Từ vựng',
        vi_du: item.vi_du || '',
        vi_du_dich: item.vi_du_dich || '',
        nghia_tieng_han: item.nghia_tieng_han || '',
        nghia_tieng_anh: item.nghia_tieng_anh || '',
        phien_am_tieng_han: item.phien_am_tieng_han || '',
        audio_url: item.audio_url,
        hinh_url: item.hinh_url,
        ngon_ngu: wordLang,
        chu_de: item.chu_de || 'Nhập file',
        cap_do: item.cap_do || 'Tổng hợp',
        bai_hoc: item.bai_hoc || 'Bài 1',
        nguon_goc: item.nguon_goc || 'Import CSV/Excel',
        retention_level: item.retention_level || 'chua_danh_gia',
        is_added_today_flashcard: Boolean(item.is_added_today_flashcard || item.is_starred),
        is_starred: Boolean(item.is_starred || item.is_added_today_flashcard),
        added_to_today_flashcard_at: item.added_to_today_flashcard_at || ((item.is_added_today_flashcard || item.is_starred) ? new Date().toISOString() : undefined),
        srs_box: 0,
        srs_next_review: new Date().toISOString(),
        srs_interval: 0,
        srs_ease: 2.5,
        times_reviewed: 0,
        times_correct: 0,
        user_id: currentUser.user_id,
        created_at: new Date().toISOString().split('T')[0],
      });
      count++;
    });

    if (newItems.length > 0) {
      setVocabulary((prev) => {
        const merged = cleanDeduplicateVocab([...newItems, ...prev]);
        idbSet('vocabulary', merged).catch(() => {});
        return merged;
      });
      safeFetchWithTimeout(
        '/api/vocabulary/batch-add',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: newItems }),
        },
        10000
      ).catch((err) => {
        console.warn('Lỗi ghi danh sách từ vựng lên máy chủ Cloud:', err);
      });
      if (SupabaseService.isConfigured()) {
        SupabaseService.saveVocabularyBatch(newItems).catch((err) => {
          console.warn('Lỗi lưu danh sách từ vựng vào Supabase:', err);
        });
      }
      updateUser({ total_points: (currentUser.total_points || 0) + count * 5 });
    }
    return count;
  };

  const recordSRSRating = (wordId: string, rating: RecallQuality) => {
    const targetWord = vocabulary.find((w) => w.word_id === wordId);
    if (!targetWord) return;

    let retention: VocabularyRetentionLevel = 'chua_thuoc';
    if (rating === 'hard') retention = 'quen';
    else if (rating === 'good') retention = 'hoi_nho';
    else if (rating === 'easy') retention = 'nho';

    const srsUpdate = calculateNextSRS(targetWord, rating);
    const updatedWord: VocabularyItem = {
      ...targetWord,
      ...srsUpdate,
      retention_level: retention,
      last_reviewed: new Date().toISOString(),
    };

    updateVocabulary(updatedWord);

    // Add points for studying
    const pts = rating === 'easy' ? 15 : rating === 'good' ? 10 : rating === 'hard' ? 5 : 2;
    updateUser({ total_points: (currentUser.total_points || 0) + pts });
  };

  const toggleTodayFlashcard = (itemOrId: string | Partial<VocabularyItem>): VocabularyItem | null => {
    if (typeof itemOrId === 'string') {
      const existing = vocabulary.find((w) => w.word_id === itemOrId);
      if (existing) {
        const nextVal = !(existing.is_added_today_flashcard || existing.is_starred);
        const updated: VocabularyItem = {
          ...existing,
          is_added_today_flashcard: nextVal,
          is_starred: nextVal,
          added_to_today_flashcard_at: nextVal ? new Date().toISOString() : undefined,
        };
        updateVocabulary(updated);
        return updated;
      }
      return null;
    } else {
      const searchWord = (itemOrId.tu || '').trim().toLowerCase();
      const existing = vocabulary.find(
        (w) =>
          (itemOrId.word_id && w.word_id === itemOrId.word_id) ||
          (searchWord && w.tu.trim().toLowerCase() === searchWord && w.ngon_ngu === (itemOrId.ngon_ngu || currentLanguage))
      );
      if (existing) {
        const nextVal = typeof itemOrId.is_added_today_flashcard === 'boolean'
          ? itemOrId.is_added_today_flashcard
          : typeof itemOrId.is_starred === 'boolean'
          ? itemOrId.is_starred
          : !(existing.is_added_today_flashcard || existing.is_starred);
        const updated: VocabularyItem = {
          ...existing,
          is_added_today_flashcard: nextVal,
          is_starred: nextVal,
          added_to_today_flashcard_at: nextVal ? (existing.added_to_today_flashcard_at || new Date().toISOString()) : undefined,
        };
        updateVocabulary(updated);
        return updated;
      } else {
        if (itemOrId.is_added_today_flashcard === false || itemOrId.is_starred === false) {
          return null;
        }
        const added = addVocabulary({
          ...itemOrId,
          is_added_today_flashcard: true,
          is_starred: true,
          added_to_today_flashcard_at: new Date().toISOString(),
          retention_level: itemOrId.retention_level || 'chua_danh_gia',
        });
        return added;
      }
    }
  };

  const updateRetentionLevel = (wordId: string, level: VocabularyRetentionLevel) => {
    let targetWord = vocabulary.find((w) => w.word_id === wordId);
    if (!targetWord) {
      targetWord = vocabulary.find((w) => w.word_id?.toLowerCase() === wordId?.toLowerCase());
    }
    if (!targetWord) return;
    const updatedWord: VocabularyItem = {
      ...targetWord,
      retention_level: level,
      last_reviewed: new Date().toISOString(),
    };
    updateVocabulary(updatedWord);
  };

  const resetAllRetentionToUnrated = async (targetLang?: LanguageCode) => {
    let resetItems: VocabularyItem[] = [];
    setVocabulary((prev) => {
      const updated = prev.map((w) => {
        if (!targetLang || w.ngon_ngu === targetLang) {
          const resetItem: VocabularyItem = {
            ...w,
            retention_level: 'chua_danh_gia' as VocabularyRetentionLevel,
            srs_box: 0,
            srs_interval: 0,
            times_reviewed: 0,
            times_correct: 0,
            last_reviewed: null,
          };
          resetItems.push(resetItem);
          return resetItem;
        }
        return w;
      });
      idbSet('vocabulary', updated).catch(() => {});
      return updated;
    });

    if (SupabaseService.isConfigured() && resetItems.length > 0) {
      SupabaseService.saveVocabularyBatch(resetItems).catch(() => {});
    }

    try {
      await safeFetchWithTimeout(
        '/api/sync/reset-all-retention',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lang: targetLang }),
        },
        5000
      );
    } catch (e) {
      console.warn('Lỗi gửi reset-all-retention:', e);
    }
  };

  // Deck operations
  const addDeck = (deck: Partial<Deck>): Deck => {
    const newDeck: Deck = {
      deck_id: `deck_${Date.now()}`,
      ten_bo: deck.ten_bo || 'Bộ từ mới',
      ngon_ngu: deck.ngon_ngu || currentLanguage,
      mo_ta: deck.mo_ta || '',
      nguoi_tao: currentUser.user_id,
      danh_sach_word_id: deck.danh_sach_word_id || [],
      che_do_chia_se: deck.che_do_chia_se || 'shared',
      color: deck.color || 'from-indigo-500 to-purple-600',
      icon: deck.icon || '📚',
      created_at: new Date().toISOString().split('T')[0],
    };
    setDecks((prev) => [newDeck, ...prev]);
    idbSet('decks', [newDeck, ...decks]).catch(() => {});
    safeFetchWithTimeout(
      '/api/decks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newDeck),
      },
      5000
    ).catch(() => {});
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveDeck(newDeck).catch(() => {});
    }
    return newDeck;
  };

  const updateDeck = (deck: Deck) => {
    setDecks((prev) => {
      const updated = prev.map((d) => (d.deck_id === deck.deck_id ? deck : d));
      idbSet('decks', updated).catch(() => {});
      return updated;
    });
    safeFetchWithTimeout(
      '/api/decks',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(deck),
      },
      5000
    ).catch(() => {});
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveDeck(deck).catch(() => {});
    }
  };

  const deleteDeck = (deckId: string) => {
    setDecks((prev) => {
      const filtered = prev.filter((d) => d.deck_id !== deckId);
      idbSet('decks', filtered).catch(() => {});
      return filtered;
    });
    safeFetchWithTimeout(
      `/api/decks/${encodeURIComponent(deckId)}`,
      { method: 'DELETE' },
      5000
    ).catch(() => {});
    if (SupabaseService.isConfigured()) {
      SupabaseService.deleteDecks([deckId]).catch(() => {});
    }
  };

  // Grammar operations
  const addGrammar = (item: Partial<GrammarItem>): GrammarItem => {
    const newGr: GrammarItem = {
      grammar_id: `gr_${Date.now()}`,
      cau_truc: item.cau_truc || '',
      giai_thich: item.giai_thich || '',
      vi_du: item.vi_du || '',
      vi_du_dich: item.vi_du_dich || '',
      ngon_ngu: item.ngon_ngu || currentLanguage,
      cap_do: item.cap_do || 'Cơ bản',
      bai_hoc: item.bai_hoc || (item.tags?.find((t) => /^Bài\s*\d+/i.test(t))) || 'Bài 1',
      ghi_chu: item.ghi_chu || '',
      tags: item.tags || ['Ngữ pháp'],
      user_id: currentUser.user_id,
      created_at: new Date().toISOString().split('T')[0],
    };
    setGrammar((prev) => [newGr, ...prev]);
    idbSet('grammar', [newGr, ...grammar]).catch(() => {});
    safeFetchWithTimeout(
      '/api/grammar',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newGr),
      },
      5000
    ).catch(() => {});
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveGrammar(newGr).catch(() => {});
    }
    return newGr;
  };

  const updateGrammar = (item: GrammarItem) => {
    setGrammar((prev) => {
      const updated = prev.map((g) => (g.grammar_id === item.grammar_id ? item : g));
      idbSet('grammar', updated).catch(() => {});
      return updated;
    });
    safeFetchWithTimeout(
      `/api/grammar/${encodeURIComponent(item.grammar_id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(item),
      },
      5000
    ).catch(() => {});
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveGrammar(item).catch(() => {});
    }
  };

  const batchDeleteGrammar = async (grammarIds: string[]): Promise<number> => {
    if (!grammarIds || grammarIds.length === 0) return 0;
    const idSet = new Set(grammarIds);

    // 1. Immediately update in-memory state & IndexedDB
    setGrammar((prev) => {
      const filtered = prev.filter((g) => !idSet.has(g.grammar_id));
      idbSet('grammar', filtered).catch(() => {});
      return filtered;
    });

    // 2. Send delete command to Server cloud store
    try {
      await safeFetchWithTimeout(
        '/api/sync/delete-grammar',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grammarIds }),
        },
        5000
      );
    } catch (e) {
      console.warn('Không thể gửi yêu cầu xóa ngữ pháp lên máy chủ:', e);
    }

    // 3. Immediately delete from Supabase Cloud
    try {
      await SupabaseService.deleteGrammar(grammarIds);
    } catch (e) {
      console.warn('Lỗi khi xóa ngữ pháp khỏi Supabase Cloud:', e);
    }

    return grammarIds.length;
  };

  const deleteGrammar = (grammarId: string) => {
    batchDeleteGrammar([grammarId]).catch((e) => {
      console.error('Lỗi khi xóa ngữ pháp:', e);
    });
  };

  const cleanAllDuplicateGrammar = async (
    lang?: LanguageCode
  ): Promise<{ success: boolean; deletedCount: number; message: string }> => {
    const targetLang = lang || currentLanguage;
    const map = new Map<string, GrammarItem[]>();
    const listToCheck = grammar.filter((g) => !lang || g.ngon_ngu === targetLang);

    listToCheck.forEach((item) => {
      const langKey = (item.ngon_ngu || 'ko').trim().toLowerCase();
      const structKey = normalizeGrammarKey(item.cau_truc || '');
      if (!structKey) return;
      const key = `${langKey}:${structKey}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    });

    const idsToDelete: string[] = [];
    map.forEach((items) => {
      if (items.length > 1) {
        // Sort items: keep richest/most complete entry
        const sorted = [...items].sort((a, b) => {
          const scoreA = (a.vi_du ? 2 : 0) + (a.vi_du_dich ? 2 : 0) + ((a.giai_thich || '').length > 20 ? 1 : 0) + (a.tags?.length || 0);
          const scoreB = (b.vi_du ? 2 : 0) + (b.vi_du_dich ? 2 : 0) + ((b.giai_thich || '').length > 20 ? 1 : 0) + (b.tags?.length || 0);
          if (scoreB !== scoreA) return scoreB - scoreA;
          const timeA = new Date(a.created_at || 0).getTime();
          const timeB = new Date(b.created_at || 0).getTime();
          if (timeA !== timeB) return timeB - timeA;
          return (b.grammar_id || '').localeCompare(a.grammar_id || '');
        });

        // Keep index 0, mark other duplicate copies for deletion
        for (let i = 1; i < sorted.length; i++) {
          idsToDelete.push(sorted[i].grammar_id);
        }
      }
    });

    if (idsToDelete.length > 0) {
      await batchDeleteGrammar(idsToDelete);
    }

    // Also run cleanDeduplicateGrammar to sanitize and deduplicate remaining items
    setGrammar((prev) => {
      const sanitized = cleanDeduplicateGrammar(prev);
      idbSet('grammar', sanitized).catch(() => {});
      return sanitized;
    });

    return {
      success: true,
      deletedCount: idsToDelete.length,
      message: idsToDelete.length > 0
        ? `Đã dọn dẹp và xóa sạch thành công ${idsToDelete.length} cấu trúc ngữ pháp trùng lặp!`
        : 'Đã chuẩn hóa và làm sạch tất cả ngữ pháp!',
    };
  };

  const batchAddGrammar = (items: Partial<GrammarItem>[]): number => {
    let count = 0;
    const newItems: GrammarItem[] = [];

    items.forEach((item) => {
      if (!item.cau_truc || !item.giai_thich) return;
      newItems.push({
        grammar_id: `gr_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        cau_truc: item.cau_truc.trim(),
        giai_thich: item.giai_thich.trim(),
        vi_du: item.vi_du || '',
        vi_du_dich: item.vi_du_dich || '',
        ngon_ngu: item.ngon_ngu || currentLanguage,
        cap_do: item.cap_do || 'Cơ bản',
        bai_hoc: item.bai_hoc || (item.tags?.find((t) => /^Bài\s*\d+/i.test(t))) || 'Bài 1',
        ghi_chu: item.ghi_chu || '',
        tags: item.tags && item.tags.length > 0 ? item.tags : ['Sách giáo khoa'],
        user_id: currentUser.user_id,
        created_at: new Date().toISOString().split('T')[0],
      });
      count++;
    });

    if (newItems.length > 0) {
      setGrammar((prev) => {
        const merged = [...newItems, ...prev];
        idbSet('grammar', merged).catch(() => {});
        return merged;
      });
      safeFetchWithTimeout(
        '/api/grammar/batch-add',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: newItems }),
        },
        10000
      ).catch((err) => {
        console.warn('Lỗi ghi danh sách ngữ pháp lên máy chủ Cloud:', err);
      });
      if (SupabaseService.isConfigured()) {
        SupabaseService.saveGrammarBatch(newItems).catch(() => {});
      }
      updateUser({ total_points: (currentUser.total_points || 0) + count * 8 });
    }
    return count;
  };

  // Review sessions & mock tests
  const addReviewSession = (session: Omit<ReviewSession, 'session_id'>) => {
    const newSession: ReviewSession = {
      ...session,
      session_id: `session_${Date.now()}`,
    };
    setReviewSessions((prev) => {
      const next = [newSession, ...prev];
      idbSet('review_sessions', next).catch(() => {});
      return next;
    });
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveReviewSession(newSession).catch(() => {});
    }
    updateUser({ total_points: (currentUser.total_points || 0) + session.diem });
  };

  const addMockTestRecord = (test: MockTestRecord) => {
    setMockTests((prev) => {
      const next = [test, ...prev];
      idbSet('mock_tests', next).catch(() => {});
      return next;
    });
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveMockTestRecord(test).catch(() => {});
    }
    const earnedPoints = Math.round((test.diem_so / (test.tong_diem || 100)) * 100);
    updateUser({ total_points: (currentUser.total_points || 0) + earnedPoints });
  };

  const addListeningExercise = (ex: ListeningExercise) => {
    setListeningExercises((prev) => {
      const next = [ex, ...prev];
      idbSet('listening', next).catch(() => {});
      return next;
    });
  };

  const addStudyTime = (minutes: number, score: number = 0) => {
    const today = new Date().toISOString().split('T')[0];
    setProgressLogs((prev) => {
      let next: ProgressRecord[];
      const existing = prev.find((p) => p.user_id === currentUser.user_id && p.ngay === today && p.ngon_ngu === currentLanguage);
      if (existing) {
        const updatedRecord = {
          ...existing,
          thoi_gian_hoc_phut: existing.thoi_gian_hoc_phut + minutes,
          score_earned: existing.score_earned + score,
        };
        next = prev.map((p) => (p === existing ? updatedRecord : p));
        if (SupabaseService.isConfigured()) {
          SupabaseService.saveProgressRecord(updatedRecord).catch(() => {});
        }
      } else {
        const newRecord: ProgressRecord = {
          user_id: currentUser.user_id,
          ngon_ngu: currentLanguage,
          ngay: today,
          so_tu_moi: 0,
          streak: currentUser.streak || 1,
          thoi_gian_hoc_phut: minutes,
          score_earned: score,
        };
        next = [newRecord, ...prev];
        if (SupabaseService.isConfigured()) {
          SupabaseService.saveProgressRecord(newRecord).catch(() => {});
        }
      }
      idbSet('progress_logs', next).catch(() => {});
      return next;
    });
  };

  const addJournalEntry = (entry: Omit<JournalEntry, 'entry_id' | 'created_at'>): JournalEntry => {
    const newEntry: JournalEntry = {
      ...entry,
      entry_id: `journal_${Date.now()}`,
      created_at: new Date().toISOString(),
    };
    setJournalEntries((prev) => {
      const next = [newEntry, ...prev];
      idbSet('journal', next).catch(() => {});
      return next;
    });
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveJournalEntry(newEntry).catch(() => {});
    }
    updateUser({ total_points: (currentUser.total_points || 0) + 50 });
    return newEntry;
  };

  const addNotification = (noti: Omit<NotificationItem, 'noti_id'>) => {
    const newNoti: NotificationItem = {
      ...noti,
      noti_id: `noti_${Date.now()}`,
    };
    setNotifications((prev) => {
      const next = [newNoti, ...prev];
      idbSet('notifications', next).catch(() => {});
      return next;
    });
  };

  const markNotificationRead = (notiId: string) => {
    setNotifications((prev) => {
      const next = prev.map((n) => (n.noti_id === notiId ? { ...n, da_doc: true } : n));
      idbSet('notifications', next).catch(() => {});
      return next;
    });
  };

  const saveChatConversation = (conv: ChatConversation) => {
    setChatHistory((prev) => {
      const idx = prev.findIndex((c) => c.chat_id === conv.chat_id);
      let next: ChatConversation[];
      if (idx >= 0) {
        next = [...prev];
        next[idx] = conv;
      } else {
        next = [conv, ...prev];
      }
      idbSet('chat_history', next).catch(() => {});
      return next;
    });
    if (SupabaseService.isConfigured()) {
      SupabaseService.saveChatConversation(conv).catch(() => {});
    }
  };

  const deleteChatConversation = (chatId: string) => {
    setChatHistory((prev) => {
      const next = prev.filter((c) => c.chat_id !== chatId);
      idbSet('chat_history', next).catch(() => {});
      return next;
    });
    SupabaseService.deleteChatConversation(chatId).catch(() => {});
  };

  const clearChatHistory = () => {
    setChatHistory([]);
  };

  const updateSheetsConfig = (cfg: Partial<GoogleSheetsConfig>) => {
    setSheetsConfig((prev) => ({ ...prev, ...cfg }));
  };

  const pushToGoogleSheetsAuto = async () => {
    // Disabled auto push to Google Sheets
    return;
  };

  // Google Sheets Push & Pull
  const syncGoogleSheets = async (): Promise<{ success: boolean; message: string }> => {
    if (!sheetsConfig.scriptUrl) {
      return { success: false, message: 'Vui lòng nhập URL Google Apps Script trong phần Cài đặt đồng bộ' };
    }

    setIsSyncing(true);
    try {
      const payload: SheetsPayload = {
        users: [currentUser],
        vocabulary,
        decks,
        grammar,
        reviewSessions,
        tests: mockTests,
        listening: listeningExercises,
        progress: progressLogs,
        journal: journalEntries,
        notifications,
        chatHistory,
      };

      const result = await GoogleSheetsService.syncToGoogleSheets(sheetsConfig.scriptUrl, payload);
      setSheetsConfig((prev) => ({ ...prev, lastSyncedAt: new Date().toISOString() }));
      return result;
    } catch (e: any) {
      return { success: false, message: e.message || 'Lỗi khi đồng bộ lên Google Sheets' };
    } finally {
      setIsSyncing(false);
    }
  };

  const pullGoogleSheets = async (): Promise<{ success: boolean; message: string }> => {
    const targetUrl = sheetsConfig.scriptUrl || sheetsConfig.spreadsheetUrlOrId || '';

    if (!targetUrl) {
      return { success: false, message: 'Google Sheets chưa được cấu hình. Vui lòng nhập đường dẫn URL Google Sheets hoặc Web App Script URL trong Cài đặt.' };
    }

    setIsSyncing(true);
    try {
      const data = await GoogleSheetsService.pullFromGoogleSheets(targetUrl);
      if (data) {
        const vocab = data.vocabulary || data.Vocabulary;
        if (Array.isArray(vocab) && vocab.length > 0) {
          setVocabulary((prev) => cleanDeduplicateVocab([...vocab, ...prev]));
        }

        const gram = data.grammar || data.Grammar;
        if (Array.isArray(gram) && gram.length > 0) {
          setGrammar((prev) => cleanDeduplicateGrammar([...gram, ...prev]));
        }

        const dks = data.decks || data.Decks;
        if (Array.isArray(dks) && dks.length > 0) {
          setDecks((prev) => cleanDeduplicateDecks([...dks, ...prev]));
        }

        const usr = data.users || data.Users;
        if (Array.isArray(usr) && usr.length > 0) setCurrentUser(usr[0]);

        const rev = data.reviewSessions || data.ReviewSessions;
        if (Array.isArray(rev) && rev.length > 0) setReviewSessions(rev);

        const tsts = data.tests || data.Tests;
        if (Array.isArray(tsts) && tsts.length > 0) setMockTests(tsts);

        const lst = data.listening || data.Listening;
        if (Array.isArray(lst) && lst.length > 0) setListeningExercises(lst);

        const prg = data.progress || data.Progress;
        if (Array.isArray(prg) && prg.length > 0) setProgressLogs(prg);

        const jrn = data.journal || data.Journal;
        if (Array.isArray(jrn) && jrn.length > 0) setJournalEntries(jrn);

        const notis = data.notifications || data.Notifications;
        if (Array.isArray(notis) && notis.length > 0) setNotifications(notis);

        const chats = data.chatHistory || data.ChatHistory;
        if (Array.isArray(chats) && chats.length > 0) setChatHistory(chats);

        const now = new Date().toISOString();
        setSheetsConfig((prev) => ({ ...prev, lastSyncedAt: now }));

        addNotification({
          user_id: currentUser.user_id,
          loai: 'milestone',
          noi_dung: `🔄 Tự động đồng bộ thành công với Google Sheets lúc ${new Date().toLocaleTimeString('vi-VN')}`,
          thoi_gian: now,
          da_doc: false,
        });

        return { success: true, message: 'Đã tải và đồng bộ dữ liệu mới nhất từ Google Sheets thành công!' };
      }
      return { success: false, message: 'Không có dữ liệu trả về từ Google Sheets' };
    } catch (e: any) {
      return { success: false, message: e.message || 'Lỗi khi tải dữ liệu từ Google Sheets' };
    } finally {
      setIsSyncing(false);
    }
  };

  const isImportingRef = useRef<boolean>(false);
  const lastSupabaseVocabHashRef = useRef<string>('');
  const lastSupabaseGrammarHashRef = useRef<string>('');

  const exportToSupabase = async (): Promise<{ success: boolean; message: string }> => {
    if (isImportingRef.current) return { success: true, message: 'Đang tải dữ liệu, tạm dừng đẩy tự động' };
    setIsSyncing(true);
    try {
      const res = await SupabaseService.pushAllData({
        userProfile: currentUser,
        vocabulary,
        decks,
        grammar,
        reviewSessions,
        mockTests,
        progressRecords: progressLogs,
        journalEntries,
        notifications,
        chatConversations: chatHistory,
      });
      return res;
    } catch (e: any) {
      return { success: false, message: e.message || 'Lỗi khi đẩy dữ liệu lên Supabase' };
    } finally {
      setIsSyncing(false);
    }
  };

  const importFromSupabase = async (silent = false): Promise<{ success: boolean; message: string }> => {
    if (!silent) setIsSyncing(true);
    try {
      isImportingRef.current = true;
      const res = await SupabaseService.pullAllData();
      if (res.success && res.data) {
        if (res.data.userProfile) setCurrentUser(res.data.userProfile);

        if (Array.isArray(res.data.vocabulary)) {
          if (res.data.vocabulary.length > 0) {
            const clean = cleanDeduplicateVocab(res.data.vocabulary);
            setVocabulary(clean);
            idbSet('vocabulary', clean).catch(() => {});
          }
        }

        if (Array.isArray(res.data.grammar)) {
          if (res.data.grammar.length > 0) {
            const clean = cleanDeduplicateGrammar(res.data.grammar);
            setGrammar(clean);
            idbSet('grammar', clean).catch(() => {});
          }
        }

        if (Array.isArray(res.data.decks)) {
          if (res.data.decks.length > 0) {
            const clean = cleanDeduplicateDecks(res.data.decks);
            setDecks(clean);
            idbSet('decks', clean).catch(() => {});
          }
        }

        if (Array.isArray(res.data.reviewSessions) && res.data.reviewSessions.length > 0) {
          setReviewSessions(res.data.reviewSessions);
          idbSet('review_sessions', res.data.reviewSessions).catch(() => {});
        }

        if (Array.isArray(res.data.mockTests) && res.data.mockTests.length > 0) {
          setMockTests(res.data.mockTests);
          idbSet('mock_tests', res.data.mockTests).catch(() => {});
        }

        if (Array.isArray(res.data.progressRecords) && res.data.progressRecords.length > 0) {
          setProgressLogs(res.data.progressRecords);
          idbSet('progress_logs', res.data.progressRecords).catch(() => {});
        }

        if (Array.isArray(res.data.journalEntries) && res.data.journalEntries.length > 0) {
          setJournalEntries(res.data.journalEntries);
          idbSet('journal', res.data.journalEntries).catch(() => {});
        }

        if (Array.isArray(res.data.chatConversations) && res.data.chatConversations.length > 0) {
          setChatHistory(res.data.chatConversations);
          idbSet('chat_history', res.data.chatConversations).catch(() => {});
        }

        if (Array.isArray(res.data.notifications) && res.data.notifications.length > 0) {
          setNotifications(res.data.notifications);
          idbSet('notifications', res.data.notifications).catch(() => {});
        }

        return { success: true, message: 'Đã nhập dữ liệu từ Supabase Cloud thành công!' };
      }
      return res;
    } catch (e: any) {
      return { success: false, message: e.message || 'Lỗi khi tải dữ liệu từ Supabase' };
    } finally {
      if (!silent) setIsSyncing(false);
      setTimeout(() => {
        isImportingRef.current = false;
      }, 3000);
    }
  };

  const [isCloudSyncing, setIsCloudSyncing] = useState<boolean>(false);
  const [lastCloudSyncedAt, setLastCloudSyncedAt] = useState<string>('');
  const lastServerTimestampRef = useRef<string>('');
  const isPushingRef = useRef<boolean>(false);


  const syncWithCloudServer = async (silent = false): Promise<{ success: boolean; message: string }> => {
    // On Vercel or remote cloud hosting, data is stored in IndexedDB and Supabase.
    // Skip /api/sync/store to prevent 500 errors.
    if (typeof window !== 'undefined' && !['localhost', '127.0.0.1'].includes(window.location.hostname)) {
      return { success: true, message: 'Dữ liệu hoạt động an toàn qua IndexedDB & Supabase Cloud' };
    }
    try {
      if (!silent) setIsCloudSyncing(true);

      // In silent/background mode, check lightweight status first to prevent transferring large payloads
      if (silent && lastServerTimestampRef.current) {
        try {
          const statusRes = await safeFetchWithTimeout('/api/sync/status', {}, 5000);
          if (statusRes.status === 404) {
            // Running on static host (e.g. Vercel) without Express backend
            return { success: false, message: 'Môi trường static host, sử dụng Supabase' };
          }
          if (statusRes.ok) {
            const statusJson = await statusRes.json();
            if (statusJson.lastUpdated && statusJson.lastUpdated === lastServerTimestampRef.current) {
              return { success: true, message: 'Dữ liệu đã mới nhất' };
            }
          }
        } catch {
          // If status check fails, proceed with normal fetch or skip silently
          return { success: false, message: 'Máy chủ tạm thời bận' };
        }
      }

      const res = await safeFetchWithTimeout('/api/sync/store', {}, 10000);
      if (res.status === 404) {
        return { success: false, message: 'Vercel static host (hãy đồng bộ bằng Supabase)' };
      }
      if (!res.ok) {
        return { success: false, message: 'Máy chủ Cloud tạm thời không phản hồi, đã tự động dùng bộ nhớ máy' };
      }
      const json = await res.json();
      const serverStore = json.store || {};
      const serverUpdated = json.lastUpdated || '';

      isApplyingServerStoreRef.current = true;

      if (serverStore.isCleared) {
        setVocabulary([]);
        setGrammar([]);
        setDecks([]);
        setReviewSessions([]);
        setMockTests([]);
        setListeningExercises([]);
        setProgressLogs([]);
        setJournalEntries([]);
        setNotifications([]);
        setChatHistory([]);
        idbClear().catch(() => {});
        localStorage.clear();
        setTimeout(() => {
          isApplyingServerStoreRef.current = false;
        }, 2000);
        return { success: true, message: 'Dữ liệu đã được xóa sạch trên tất cả trình duyệt' };
      }

      // Skip if server hasn't been updated since our last sync
      if (silent && serverUpdated && serverUpdated === lastServerTimestampRef.current) {
        isApplyingServerStoreRef.current = false;
        return { success: true, message: 'Dữ liệu đã mới nhất' };
      }

      let hasLocalItems = false;

      // Update Vocabulary
      if (Array.isArray(serverStore.vocabulary)) {
        if (serverStore.vocabulary.length > 0) {
          const cleanVocab = cleanDeduplicateVocab(serverStore.vocabulary);
          setVocabulary(cleanVocab);
          idbSet('vocabulary', cleanVocab).catch(() => {});
        } else if (vocabulary.length > 0) {
          hasLocalItems = true;
        }
      }

      // Update Grammar
      if (Array.isArray(serverStore.grammar)) {
        if (serverStore.grammar.length > 0) {
          const cleanGram = cleanDeduplicateGrammar(serverStore.grammar);
          setGrammar(cleanGram);
          idbSet('grammar', cleanGram).catch(() => {});
        } else if (grammar.length > 0) {
          hasLocalItems = true;
        }
      }

      // Update Decks
      if (Array.isArray(serverStore.decks)) {
        if (serverStore.decks.length > 0) {
          const cleanDks = cleanDeduplicateDecks(serverStore.decks);
          setDecks(cleanDks);
          idbSet('decks', cleanDks).catch(() => {});
        } else if (decks.length > 0) {
          hasLocalItems = true;
        }
      }

      // Update Review Sessions
      if (Array.isArray(serverStore.reviewSessions) && serverStore.reviewSessions.length > 0) {
        setReviewSessions(serverStore.reviewSessions);
        idbSet('review_sessions', serverStore.reviewSessions).catch(() => {});
      }

      // Update Progress Logs
      if (Array.isArray(serverStore.progressLogs) && serverStore.progressLogs.length > 0) {
        setProgressLogs(serverStore.progressLogs);
        idbSet('progress_logs', serverStore.progressLogs).catch(() => {});
      }

      // Update Journal Entries
      if (Array.isArray(serverStore.journalEntries) && serverStore.journalEntries.length > 0) {
        setJournalEntries(serverStore.journalEntries);
        idbSet('journal', serverStore.journalEntries).catch(() => {});
      }

      // Update Notifications
      if (Array.isArray(serverStore.notifications) && serverStore.notifications.length > 0) {
        setNotifications(serverStore.notifications);
        idbSet('notifications', serverStore.notifications).catch(() => {});
      }

      // Update Chat History
      if (Array.isArray(serverStore.chatHistory) && serverStore.chatHistory.length > 0) {
        setChatHistory(serverStore.chatHistory);
        idbSet('chat_history', serverStore.chatHistory).catch(() => {});
      }

      if (serverStore.sheetsConfig) {
        setSheetsConfig((prev) => ({ ...prev, ...serverStore.sheetsConfig }));
      }

      if (serverStore.currentUser) {
        setCurrentUser((prev) => ({ ...prev, ...serverStore.currentUser }));
      }

      if (serverStore.currentLanguage) {
        setCurrentLanguage(serverStore.currentLanguage);
      }

      hasInitialServerSyncedRef.current = true;

      const now = new Date().toISOString();
      setLastCloudSyncedAt(now);
      if (serverUpdated) lastServerTimestampRef.current = serverUpdated;

      setTimeout(() => {
        isApplyingServerStoreRef.current = false;
      }, 2000);

      if (hasLocalItems && (!serverStore.vocabulary || serverStore.vocabulary.length === 0)) {
        pushToCloudServer();
      }

      return { success: true, message: 'Đã đồng bộ dữ liệu đám mây thành công!' };
    } catch (e: any) {
      if (!silent) {
        console.warn('Sync cloud notice:', e?.message || e);
      }
      return { success: false, message: e?.message || 'Lỗi kết nối máy chủ Cloud' };
    } finally {
      if (!silent) setIsCloudSyncing(false);
    }
  };

  const pushToCloudServer = async (overrideVocab?: VocabularyItem[]) => {
    if (typeof window !== 'undefined' && !['localhost', '127.0.0.1'].includes(window.location.hostname)) return;
    if (!hasInitialServerSyncedRef.current) return;
    if (isPushingRef.current) return;
    try {
      isPushingRef.current = true;
      const vocabToSend = overrideVocab || vocabulary;
      const res = await safeFetchWithTimeout(
        '/api/sync/store',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            store: {
              vocabulary: vocabToSend,
              grammar,
              decks,
              reviewSessions,
              mockTests,
              listeningExercises,
              progressLogs,
              journalEntries,
              notifications,
              chatHistory,
              currentUser,
              currentLanguage,
              sheetsConfig,
            },
          }),
        },
        25000
      );
      if (res.ok) {
        const json = await res.json();
        if (json.lastUpdated) {
          lastServerTimestampRef.current = json.lastUpdated;
        }
        setLastCloudSyncedAt(new Date().toISOString());
        // Notify other open tabs in the same browser to sync immediately
        try {
          syncChannelRef.current?.postMessage({ type: 'CLOUD_SYNC_UPDATED' });
        } catch (e) {}
      }
    } catch (e) {
      // Soft failure without uncaught error
    } finally {
      isPushingRef.current = false;
    }
  };

  const clearAllData = async (): Promise<{ success: boolean; message: string }> => {
    try {
      setVocabulary([]);
      setGrammar([]);
      setDecks([]);
      setReviewSessions([]);
      setMockTests([]);
      setListeningExercises([]);
      setProgressLogs([]);
      setJournalEntries([]);
      setNotifications([]);
      setChatHistory([]);

      idbClear().catch(() => {});
      localStorage.clear();

      await safeFetchWithTimeout('/api/sync/clear-all', { method: 'POST' }, 10000);

      return { success: true, message: 'Đã xóa sạch toàn bộ dữ liệu trên trang web và tất cả các trình duyệt!' };
    } catch (e: any) {
      return { success: false, message: e?.message || 'Lỗi khi xóa dữ liệu' };
    }
  };

  // 1. On Mount: Đồng bộ song song Cloud Server & Supabase để giảm một nửa thời gian tải dữ liệu khởi động
  useEffect(() => {
    const handleInitialSync = async () => {
      const tasks: Promise<any>[] = [syncWithCloudServer(false)];
      if (SupabaseService.isConfigured()) {
        lastSupabasePullRef.current = Date.now();
        tasks.push(importFromSupabase(true));
      }
      await Promise.allSettled(tasks);
      hasInitialServerSyncedRef.current = true;
    };
    handleInitialSync();
  }, []);

  // 2. Real-time background polling for cloud server changes (every 30s) and offline sync queue drainage
  useEffect(() => {
    const drainQueue = async () => {
      if (navigator.onLine && SupabaseService.isConfigured()) {
        await SupabaseService.drainSyncQueue();
      }
    };

    const interval = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      syncWithCloudServer(true);
      drainQueue();
    }, 30000);

    const handleOnlineOrFocus = () => {
      drainQueue();
      syncWithCloudServer(true);
      // Throttle kéo Supabase tối đa 60 giây/lần để tránh focus + visibilitychange bắn kép gây đơ mạng
      const now = Date.now();
      if (SupabaseService.isConfigured() && now - lastSupabasePullRef.current > 60000) {
        lastSupabasePullRef.current = now;
        importFromSupabase(true);
      }
    };

    window.addEventListener('online', handleOnlineOrFocus);
    window.addEventListener('focus', handleOnlineOrFocus);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleOnlineOrFocus();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      clearInterval(interval);
      window.removeEventListener('online', handleOnlineOrFocus);
      window.removeEventListener('focus', handleOnlineOrFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  // 3. Auto-Save to Cloud Server whenever state updates (Supabase đã được lưu tức thì theo từng thao tác CRUD nên KHÔNG push lại toàn bộ 10 bảng ở đây)
  useEffect(() => {
    if (!hasInitialServerSyncedRef.current) return;
    if (isImportingRef.current) return;
    if (isApplyingServerStoreRef.current) return;
    const timer = setTimeout(() => {
      if (!hasInitialServerSyncedRef.current) return;
      if (isImportingRef.current) return;
      if (isApplyingServerStoreRef.current) return;
      pushToCloudServer();
    }, 2500);
    return () => clearTimeout(timer);
  }, [
    vocabulary,
    grammar,
    decks,
    reviewSessions,
    mockTests,
    listeningExercises,
    progressLogs,
    journalEntries,
    notifications,
    chatHistory,
    currentUser,
    currentLanguage,
  ]);

  return (
    <AppContext.Provider
      value={{
        currentUser,
        currentLanguage,
        setCurrentLanguage,
        setLanguage: setCurrentLanguage,
        updateUser,

        vocabulary,
        currentLangVocabulary,
        addVocabulary,
        updateVocabulary,
        deleteVocabulary,
        batchDeleteVocabulary,
        cleanAllDuplicates,
        batchAddVocabulary,
        recordSRSRating,
        toggleTodayFlashcard,
        updateRetentionLevel,
        resetAllRetentionToUnrated,

        decks,
        currentLangDecks,
        addDeck,
        updateDeck,
        deleteDeck,

        grammar,
        currentLangGrammar,
        addGrammar,
        updateGrammar,
        deleteGrammar,
        batchDeleteGrammar,
        cleanAllDuplicateGrammar,
        batchAddGrammar,

        reviewSessions,
        addReviewSession,

        mockTests,
        addMockTestRecord,

        listeningExercises,
        currentLangListening,
        addListeningExercise,

        progressLogs,
        addStudyTime,

        journalEntries,
        addJournalEntry,

        notifications,
        addNotification,
        markNotificationRead,

        chatHistory,
        saveChatConversation,
        deleteChatConversation,
        clearChatHistory,

        sheetsConfig,
        updateSheetsConfig,
        syncGoogleSheets,
        pullGoogleSheets,
        isSyncing,

        exportToSupabase,
        importFromSupabase,

        syncWithCloudServer,
        clearAllData,
        isCloudSyncing,
        lastCloudSyncedAt,
        isRealtimeConnected,
        realtimeLastSyncTime,
        realtimeSyncNotice,

        activeNav,
        setActiveNav,
        selectedDeckId,
        setSelectedDeckId,
        selectedGameMode,
        setSelectedGameMode,
        selectedLevelFilter,
        setSelectedLevelFilter,
        pendingGameFilters,
        setPendingGameFilters,
        pendingVocabFilters,
        setPendingVocabFilters,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
