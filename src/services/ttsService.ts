import { LanguageCode } from '../types';

class TTSService {
  private voices: SpeechSynthesisVoice[] = [];
  private bestVoiceCache = new Map<string, SpeechSynthesisVoice | null>();
  private activeUtterance: SpeechSynthesisUtterance | null = null;
  private activeSafetyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSpeakTimer: ReturnType<typeof setTimeout> | null = null;
  private speakSeq = 0;

  constructor() {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.loadVoices();
      window.speechSynthesis.onvoiceschanged = () => {
        this.loadVoices();
      };
    }
  }

  private loadVoices() {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      const list = window.speechSynthesis.getVoices();
      if (list && list.length > 0) {
        this.voices = list;
        this.bestVoiceCache.clear();
      }
    }
  }

  /**
   * Pick the lowest-latency voice for the target language.
   * Strongly prefers local OS voices (`localService === true`) over network voices
   * so pronunciation starts instantaneously (0ms) without waiting for remote audio downloads.
   */
  private getBestVoice(targetLangCode: string): SpeechSynthesisVoice | null {
    if (this.bestVoiceCache.has(targetLangCode)) {
      return this.bestVoiceCache.get(targetLangCode) || null;
    }

    if (this.voices.length === 0 && typeof window !== 'undefined' && 'speechSynthesis' in window) {
      this.voices = window.speechSynthesis.getVoices() || [];
    }

    if (this.voices.length === 0) return null;

    const langPrefix = targetLangCode.split('-')[0].toLowerCase();
    const targetLower = targetLangCode.toLowerCase();

    const matching = this.voices.filter((v) => {
      const vl = (v.lang || '').replace('_', '-').toLowerCase();
      return vl === targetLower || vl.startsWith(langPrefix + '-') || vl === langPrefix;
    });

    if (matching.length === 0) {
      this.bestVoiceCache.set(targetLangCode, null);
      return null;
    }

    // Rank voices: local native voices first -> exact locale match -> default voice
    matching.sort((a, b) => {
      const aLocal = a.localService ? 10 : 0;
      const bLocal = b.localService ? 10 : 0;
      const aExact = (a.lang || '').replace('_', '-').toLowerCase() === targetLower ? 4 : 0;
      const bExact = (b.lang || '').replace('_', '-').toLowerCase() === targetLower ? 4 : 0;
      const aDefault = a.default ? 1 : 0;
      const bDefault = b.default ? 1 : 0;
      return (bLocal + bExact + bDefault) - (aLocal + aExact + aDefault);
    });

    const chosen = matching[0] || null;
    this.bestVoiceCache.set(targetLangCode, chosen);
    return chosen;
  }

  public stop() {
    this.speakSeq++;
    if (this.pendingSpeakTimer) {
      clearTimeout(this.pendingSpeakTimer);
      this.pendingSpeakTimer = null;
    }
    if (this.activeSafetyTimer) {
      clearTimeout(this.activeSafetyTimer);
      this.activeSafetyTimer = null;
    }
    this.activeUtterance = null;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
      }
    }
  }

  /**
   * Làm sạch văn bản trước khi đọc phát âm để không đọc nhầm ký hiệu markdown,
   * phiên âm IPA/Romaja trong ngoặc vuông hoặc dấu gạch chéo.
   */
  private prepareTextForSpeech(rawText: string, language: LanguageCode): { text: string; langCode: string } {
    let cleaned = (rawText || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      // Loại bỏ chú thích phiên âm kiểu [sa-gwa] hoặc /ˈæp.əl/ để máy không đọc thành chữ rời
      .replace(/\[[^\]]{1,40}\]/g, ' ')
      .replace(/\/[^/\n]{1,40}\//g, ' ')
      // Loại bỏ ký tự Markdown & gạch đầu dòng trang trí
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/[*_~•▪▸►→⇒]+/g, ' ')
      .replace(/\|/g, ', ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!cleaned) {
      cleaned = (rawText || '').trim();
    }

    // Tự động nhận diện chữ viết thực tế để chọn giọng chuẩn nhất
    const hasHangul = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/.test(cleaned);
    const hasHanzi = /[\u4E00-\u9FFF]/.test(cleaned);
    const hasViDiacritics = /[ăâđêôơưĂÂĐÊÔƠƯàáạảãầấậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i.test(cleaned);

    let langCode = 'en-US';
    if (language === 'ko') langCode = 'ko-KR';
    else if (language === 'zh') langCode = 'zh-CN';

    if (hasHangul && !hasViDiacritics) {
      langCode = 'ko-KR';
    } else if (hasHanzi && !hasHangul && !hasViDiacritics) {
      langCode = 'zh-CN';
    } else if (hasViDiacritics && !hasHangul && !hasHanzi) {
      langCode = 'vi-VN';
    }

    return { text: cleaned, langCode };
  }

  public speak(text: string, language: LanguageCode, rate: number = 1.0, onEnd?: () => void) {
    const prepared = this.prepareTextForSpeech(text, language);
    const cleanText = prepared.text;
    if (!cleanText || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      if (onEnd) onEnd();
      return;
    }

    const synth = window.speechSynthesis;
    const seq = ++this.speakSeq;

    if (this.pendingSpeakTimer) {
      clearTimeout(this.pendingSpeakTimer);
      this.pendingSpeakTimer = null;
    }
    if (this.activeSafetyTimer) {
      clearTimeout(this.activeSafetyTimer);
      this.activeSafetyTimer = null;
    }

    const wasBusy = synth.speaking || synth.pending;
    if (wasBusy) {
      synth.cancel();
    }
    if (synth.paused) {
      synth.resume();
    }

    const utterance = new SpeechSynthesisUtterance(cleanText);
    utterance.rate = Math.max(0.5, Math.min(2.0, rate || 1.0));
    utterance.pitch = 1.0;

    const targetLangCode = prepared.langCode;
    utterance.lang = targetLangCode;

    const voice = this.getBestVoice(targetLangCode);
    if (voice) {
      utterance.voice = voice;
    }

    let finished = false;
    const finishOnce = () => {
      if (finished) return;
      finished = true;
      if (this.activeSafetyTimer) {
        clearTimeout(this.activeSafetyTimer);
        this.activeSafetyTimer = null;
      }
      if (this.activeUtterance === utterance) {
        this.activeUtterance = null;
      }
      if (onEnd) onEnd();
    };

    utterance.onend = finishOnce;
    utterance.onerror = finishOnce;

    const startNow = () => {
      if (seq !== this.speakSeq) {
        finishOnce();
        return;
      }
      this.activeUtterance = utterance;
      const estimatedMs = Math.max(3000, Math.min(20000, Math.ceil((cleanText.length * 160) / utterance.rate) + 2200));
      this.activeSafetyTimer = setTimeout(finishOnce, estimatedMs);
      synth.speak(utterance);
    };

    // Khi đang rảnh: đọc lập tức ở 0ms; khi vừa ngắt câu cũ: chờ 15ms để tránh lỗi Chrome nuốt âm sau cancel()
    if (wasBusy) {
      this.pendingSpeakTimer = setTimeout(() => {
        this.pendingSpeakTimer = null;
        startNow();
      }, 15);
    } else {
      startNow();
    }
  }

  public activeRecognition: any = null;

  public startListening(
    language: LanguageCode,
    onResult: (transcript: string) => void,
    onError?: (err: string) => void
  ) {
    this.stopListening();
    this.activeRecognition = this.startSpeechRecognition(
      language,
      onResult,
      (err) => {
        if (onError) onError(err);
      },
      () => {
        this.activeRecognition = null;
      }
    );
  }

  public stopListening() {
    if (this.activeRecognition) {
      try {
        this.activeRecognition.stop();
      } catch (e) {}
      this.activeRecognition = null;
    }
  }

  /**
   * Compare pronunciation accuracy using Web Speech Recognition (if supported in browser)
   */
  public startSpeechRecognition(
    language: LanguageCode,
    onResult: (transcript: string) => void,
    onError: (err: string) => void,
    onEnd: () => void
  ) {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      onError('Trình duyệt chưa hỗ trợ nhận diện giọng nói trực tiếp.');
      onEnd();
      return null;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.continuous = false;
      recognition.interimResults = false;

      let langCode = 'en-US';
      if (language === 'ko') langCode = 'ko-KR';
      if (language === 'zh') langCode = 'zh-CN';

      recognition.lang = langCode;

      recognition.onresult = (event: any) => {
        const transcript = event.results[0][0].transcript;
        onResult(transcript);
      };

      recognition.onerror = (event: any) => {
        onError(event.error || 'Lỗi nhận diện âm thanh');
      };

      recognition.onend = () => {
        onEnd();
      };

      recognition.start();
      return recognition;
    } catch (e: any) {
      onError(e.message || 'Không thể mở microphone');
      onEnd();
      return null;
    }
  }
}

export const ttsService = new TTSService();
