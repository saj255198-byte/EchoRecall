// =========================================================================
// 雙引擎語音系統：支援免費瀏覽器原生 Web Speech + 選配免費 Azure Speech (F0)
// 功能：
//   1. 音效系統 (soundFx)：答對、答錯、點擊、通關慶祝音效
//   2. 聽力發音 (TTS)：支援正常語速 / 慢速龜速模式、Azure Neural TTS 快取
//   3. 口說評測 (STT / Pronunciation Assessment)：
//      - 預設：瀏覽器 SpeechRecognition 即時辨識 + 逐詞比對評分
//      - 進階：Azure Speech SDK 發音評分（準確度/流暢度/完整度 0~100 分）
// =========================================================================
(function (global) {
  const AZURE_STORAGE_KEY = 'lexipulse_azure_config';
  const AZURE_SDK_CDN = 'https://cdn.jsdelivr.net/npm/microsoft-cognitiveservices-speech-sdk@1.40.0/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js';

  // -------------------- 1. 遊戲音效系統 --------------------
  const soundFx = {
    ctx: null,
    init() {
      if (!this.ctx) {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (AudioContext) this.ctx = new AudioContext();
      }
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    },
    playCorrect() {
      try {
        this.init();
        const t = this.ctx.currentTime;
        const osc1 = this.ctx.createOscillator();
        const osc2 = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc1.type = 'triangle';
        osc2.type = 'sine';
        osc1.frequency.setValueAtTime(523.25, t);
        osc1.frequency.setValueAtTime(659.25, t + 0.09);
        osc2.frequency.setValueAtTime(1046.5, t + 0.09);
        gain.gain.setValueAtTime(0.14, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.38);
        osc1.connect(gain);
        osc2.connect(gain);
        gain.connect(this.ctx.destination);
        osc1.start(t);
        osc2.start(t);
        osc1.stop(t + 0.38);
        osc2.stop(t + 0.38);
      } catch (e) {}
    },
    playWrong() {
      try {
        this.init();
        const t = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(210, t);
        osc.frequency.exponentialRampToValueAtTime(125, t + 0.25);
        gain.gain.setValueAtTime(0.16, t);
        gain.gain.exponentialRampToValueAtTime(0.01, t + 0.28);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(t);
        osc.stop(t + 0.28);
      } catch (e) {}
    },
    playPop() {
      try {
        this.init();
        const t = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.frequency.setValueAtTime(420, t);
        osc.frequency.exponentialRampToValueAtTime(780, t + 0.07);
        gain.gain.setValueAtTime(0.09, t);
        gain.gain.exponentialRampToValueAtTime(0.008, t + 0.07);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(t);
        osc.stop(t + 0.07);
      } catch (e) {}
    },
    playVictory() {
      try {
        this.init();
        const notes = [523.25, 659.25, 783.99, 1046.5];
        notes.forEach((freq, idx) => {
          const t = this.ctx.currentTime + idx * 0.1;
          const osc = this.ctx.createOscillator();
          const gain = this.ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(freq, t);
          gain.gain.setValueAtTime(0.14, t);
          gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
          osc.connect(gain);
          gain.connect(this.ctx.destination);
          osc.start(t);
          osc.stop(t + 0.35);
        });
      } catch (e) {}
    }
  };

  // -------------------- 2. 文字相似度計算工具 --------------------
  function normalizeText(str) {
    return (str || '')
      .toLowerCase()
      .replace(/[^a-z0-9'\s-]/g, ' ')
      .replace(/-/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function levenshtein(a, b) {
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    return dp[m][n];
  }

  const PHONETIC_CONTRACTIONS = {
    "i'm": 'i am', "you're": 'you are', "we're": 'we are', "they're": 'they are',
    "he's": 'he is', "she's": 'she is', "it's": 'it is', "that's": 'that is',
    "don't": 'do not', "doesn't": 'does not', "didn't": 'did not', "won't": 'will not',
    "can't": 'cannot', "couldn't": 'could not', "shouldn't": 'should not', "wouldn't": 'would not',
    "isn't": 'is not', "aren't": 'are not', "i'll": 'i will', "we'll": 'we will'
  };
  const HOMOPHONE_GROUPS = [
    ['to', 'too', 'two'], ['there', 'their', 'theyre'], ['write', 'right', 'rite'],
    ['hear', 'here'], ['no', 'know'], ['new', 'knew'], ['see', 'sea'], ['for', 'four'],
    ['by', 'buy', 'bye'], ['wait', 'weight'], ['peace', 'piece'], ['role', 'roll'],
    ['cite', 'site', 'sight'], ['principal', 'principle'], ['affect', 'effect'], ['weather', 'whether']
  ];
  const HOMOPHONE_MAP = {};
  HOMOPHONE_GROUPS.forEach((grp, idx) => grp.forEach(w => { HOMOPHONE_MAP[w] = `__hp${idx}__`; }));
  const ARTICLE_SET = new Set(['a', 'an', 'the']);

  function normalizeSpokenTokens(text) {
    let low = (text || '').toLowerCase().replace(/’/g, "'").replace(/-/g, ' ');
    Object.entries(PHONETIC_CONTRACTIONS).forEach(([k, v]) => {
      low = low.replace(new RegExp(`\\b${k.replace("'", "\\'")}\\b`, 'g'), v);
    });
    return low.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  }

  function stripWeakSuffix(w) {
    for (const suf of ['ies', 'ing', 'ed', 'es', 's']) {
      if (w.length > suf.length + 2 && w.endsWith(suf)) return w.slice(0, -suf.length);
    }
    return w;
  }

  function phoneticKey(word) {
    let w = (word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return '';
    if (HOMOPHONE_MAP[w]) return HOMOPHONE_MAP[w];
    w = w.replace(/ph|gh/g, 'f').replace(/ck|qu/g, 'k').replace(/tion|sion/g, 'shn')
      .replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k').replace(/z/g, 's').replace(/v/g, 'f')
      .replace(/wr/g, 'r').replace(/kn/g, 'n');
    let dedup = w[0];
    for (let i = 1; i < w.length; i++) if (w[i] !== dedup[dedup.length - 1]) dedup += w[i];
    return dedup[0] + dedup.slice(1).replace(/[aeiouy]/g, '');
  }

  function wordsPhoneticallyMatch(rw, sw) {
    if (rw === sw) return true;
    if (HOMOPHONE_MAP[rw] && HOMOPHONE_MAP[rw] === HOMOPHONE_MAP[sw]) return true;
    if (stripWeakSuffix(rw) === stripWeakSuffix(sw)) return true;
    if (rw.length >= 3 && phoneticKey(rw) === phoneticKey(sw)) return true;
    if (rw.length >= 4 && levenshtein(rw, sw) <= 1) return true;
    if (rw.length >= 7 && levenshtein(rw, sw) <= 2) return true;
    return false;
  }

  function evaluateTranscriptMatch(referenceText, spokenText) {
    const refWords = normalizeSpokenTokens(referenceText);
    const spkWords = normalizeSpokenTokens(spokenText);
    if (!refWords.length || !spkWords.length) {
      return { score: 0, matchedWords: [], refWords };
    }
    const evalWords = refWords.length >= 4 ? refWords.filter(w => !ARTICLE_SET.has(w)) : refWords;
    const targetList = evalWords.length ? evalWords : refWords;

    // 合併相鄰 2~3 個拆字（例如 "stream line" -> "streamline"、"in voice" -> "invoice"），改善手機瀏覽器拆字誤判
    const mergedSpkWords = [...spkWords];
    for (let i = 0; i < spkWords.length - 1; i++) {
      mergedSpkWords.push(spkWords[i] + spkWords[i + 1]);
      if (i < spkWords.length - 2) {
        mergedSpkWords.push(spkWords[i] + spkWords[i + 1] + spkWords[i + 2]);
      }
    }

    let hit = 0;
    const matchedWords = targetList.map(w => {
      const ok = mergedSpkWords.some(sw => wordsPhoneticallyMatch(w, sw));
      if (ok) hit++;
      return { word: w, ok };
    });
    const score = Math.round((hit / targetList.length) * 100);
    return { score: Math.min(100, score), matchedWords, refWords: targetList };
  }

  // -------------------- 3. 雙引擎語音核心 --------------------
  const speechEngine = {
    voices: [],
    audioCache: new Map(), // key: `${voice}|${rate}|${text}` -> objectURL
    currentAudio: null,
    activeRecognizer: null,
    azureSdkPromise: null,

    config: {
      enabled: false,
      key: '',
      region: 'eastasia',
      voiceName: 'en-US-JennyNeural'
    },

    init() {
      this.loadConfig();
      if ('speechSynthesis' in window) {
        const loadVoices = () => {
          this.voices = window.speechSynthesis.getVoices();
        };
        loadVoices();
        if (window.speechSynthesis.onvoiceschanged !== undefined) {
          window.speechSynthesis.onvoiceschanged = loadVoices;
        }
      }
    },

    loadConfig() {
      try {
        const raw = localStorage.getItem(AZURE_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          this.config = {
            enabled: Boolean(parsed.enabled && parsed.key && parsed.region),
            key: (parsed.key || '').trim(),
            region: (parsed.region || 'eastasia').trim(),
            voiceName: parsed.voiceName || 'en-US-JennyNeural'
          };
        }
      } catch (e) {}
    },

    saveConfig(newCfg) {
      const allowedRegions = new Set(['eastasia', 'japaneast', 'southeastasia', 'eastus', 'westus']);
      const allowedVoices = new Set(['en-US-JennyNeural', 'en-US-AriaNeural', 'en-US-GuyNeural', 'en-GB-SoniaNeural', 'en-AU-NatashaNeural']);
      const safeRegion = allowedRegions.has((newCfg.region || '').trim()) ? newCfg.region.trim() : 'eastasia';
      const safeVoice = allowedVoices.has(newCfg.voiceName) ? newCfg.voiceName : 'en-US-JennyNeural';
      this.config = {
        enabled: Boolean(newCfg.enabled && newCfg.key && safeRegion),
        key: (newCfg.key || '').trim(),
        region: safeRegion,
        voiceName: safeVoice
      };
      try {
        localStorage.setItem(AZURE_STORAGE_KEY, JSON.stringify(this.config));
      } catch (e) {}
    },

    isAzureReady() {
      return Boolean(this.config.enabled && this.config.key && this.config.region);
    },

    getEngineBadge() {
      if (this.isAzureReady()) {
        return { label: `Azure Neural (${this.config.region})`, isAzure: true };
      }
      return { label: '瀏覽器免費語音', isAzure: false };
    },

    dialogueCancelled: false,
    mediaRecorder: null,
    mediaStream: null,

    stopAll() {
      this.dialogueCancelled = true;
      if (this.currentAudio) {
        try {
          this.currentAudio.pause();
          this.currentAudio.currentTime = 0;
        } catch (e) {}
        this.currentAudio = null;
      }
      if ('speechSynthesis' in window) {
        try { window.speechSynthesis.cancel(); } catch (e) {}
      }
    },

    getDialogueVoices() {
      if (!this.voices || this.voices.length === 0) {
        if ('speechSynthesis' in window) this.voices = window.speechSynthesis.getVoices();
      }
      const enVoices = (this.voices || []).filter(v =>
        v.lang && v.lang.startsWith('en') &&
        !v.name.includes('Desktop') && !v.name.includes('SAPI') &&
        !v.name.includes('Albert') && !v.name.includes('Bad News') &&
        !v.name.includes('Bahh') && !v.name.includes('Bells') &&
        !v.name.includes('Boing') && !v.name.includes('Bubbles') &&
        !v.name.includes('Cellos') && !v.name.includes('Deranged') &&
        !v.name.includes('Good News') && !v.name.includes('Hysterical') &&
        !v.name.includes('Jester') && !v.name.includes('Organ') &&
        !v.name.includes('Superstar') && !v.name.includes('Trinoids') &&
        !v.name.includes('Whisper') && !v.name.includes('Zarvox') &&
        !v.name.includes('Wobble') && !v.name.includes('Ralph') && !v.name.includes('Kathy')
      );

      const femalePreferred = [
        'Samantha', 'Google UK English Female', 'Microsoft Jenny Online (Natural)',
        'Microsoft Aria Online (Natural)', 'Karen', 'Moira', 'Tessa', 'Sonia', 'Natasha',
        'en-us-x-tpf', 'en-us-x-sfg', 'en-us-x-iob', 'en-gb-x-gba', 'en-au-x-aua', 'Female',
        'Google US English'
      ];
      const malePreferred = [
        'Google UK English Male', 'Daniel', 'Alex', 'Aaron', 'Arthur', 'Oliver', 'Rishi',
        'Microsoft Guy Online (Natural)', 'Microsoft Ryan Online (Natural)', 'Ryan', 'Guy',
        'en-us-x-iom', 'en-us-x-iol', 'en-us-x-tpd', 'en-gb-x-gbd', 'en-au-x-aub', 'en-au-x-aud', 'Male'
      ];

      let voiceA = null;
      let matchedFemale = false;
      for (const name of femalePreferred) {
        voiceA = enVoices.find(v => v.name.toLowerCase().includes(name.toLowerCase()));
        if (voiceA) { matchedFemale = true; break; }
      }
      if (!voiceA) voiceA = this.getBestWebSpeechVoice();

      let voiceB = null;
      let matchedMale = false;
      for (const name of malePreferred) {
        voiceB = enVoices.find(v => v.name.toLowerCase().includes(name.toLowerCase()) && (!voiceA || v.name !== voiceA.name));
        if (voiceB) { matchedMale = true; break; }
      }
      if (!voiceB) {
        // 優先找不同語系（如 en-GB / en-AU vs en-US）以拉開聲線差異
        voiceB = enVoices.find(v => voiceA && v.lang !== voiceA.lang)
          || enVoices.find(v => !voiceA || v.name !== voiceA.name)
          || voiceA;
      }
      return {
        voiceA,
        voiceB,
        hasDistinctVoices: Boolean(voiceA && voiceB && voiceA.name !== voiceB.name),
        hasOppositeGender: Boolean(matchedFemale && matchedMale && voiceA && voiceB && voiceA.name !== voiceB.name)
      };
    },

    async speakDialogue(turns, callbacks = {}) {
      const { onTurn, onDone, onAccent, slow = false } = callbacks;
      this.stopAll();
      this.dialogueCancelled = false;

      const { voiceA, voiceB, hasOppositeGender } = this.getDialogueVoices();
      const pauseMs = slow ? 550 : 450;

      // 多國口音配對（美/英/澳/加輪播，模擬多益與真實國際情境）
      const accentPairs = [
        { a: 'en-US-JennyNeural', b: 'en-GB-RyanNeural', label: '🇺🇸 US × 🇬🇧 UK' },
        { a: 'en-GB-SoniaNeural', b: 'en-US-GuyNeural', label: '🇬🇧 UK × 🇺🇸 US' },
        { a: 'en-AU-NatashaNeural', b: 'en-US-GuyNeural', label: '🇦🇺 AU × 🇺🇸 US' },
        { a: 'en-CA-ClaraNeural', b: 'en-GB-RyanNeural', label: '🇨🇦 CA × 🇬🇧 UK' }
      ];
      const chosenPair = accentPairs[Math.floor(Math.random() * accentPairs.length)];
      if (onAccent) onAccent(this.isAzureReady() ? chosenPair.label : '系統雙聲道');

      for (let i = 0; i < turns.length; i++) {
        if (this.dialogueCancelled) break;
        const t = turns[i];
        if (onTurn) onTurn(i, t.speaker);

        if (this.isAzureReady()) {
          try {
            const azureVoice = t.speaker === 'A' ? chosenPair.a : chosenPair.b;
            await this.speakWithAzureVoice(t.text, slow, azureVoice);
            await new Promise(r => setTimeout(r, pauseMs));
            continue;
          } catch (err) {
            console.warn('[Azure dialogue fallback to WebSpeech]', err);
          }
        }

        await new Promise((resolve) => {
          if (!('speechSynthesis' in window)) {
            setTimeout(resolve, 600);
            return;
          }
          try {
            const u = new SpeechSynthesisUtterance(t.text);
            const chosenVoice = t.speaker === 'A' ? voiceA : voiceB;
            if (chosenVoice) {
              u.voice = chosenVoice;
              u.lang = chosenVoice.lang || 'en-US';
            } else {
              u.lang = 'en-US';
            }
            // 明顯區分兩位對話者聲線：女聲 A 偏明亮、男聲 B 偏低沉穩重
            if (hasOppositeGender) {
              u.rate = slow ? 0.72 : (t.speaker === 'A' ? 0.90 : 0.86);
              u.pitch = t.speaker === 'A' ? 1.04 : 0.92;
            } else {
              // 若手機僅內建同性別或單一語音包，明顯拉開音高與語速差異，清楚聽出男女／雙人對話
              u.rate = slow ? (t.speaker === 'A' ? 0.74 : 0.69) : (t.speaker === 'A' ? 0.92 : 0.84);
              u.pitch = t.speaker === 'A' ? 1.18 : 0.76;
            }
            u.onend = () => setTimeout(resolve, pauseMs);
            u.onerror = () => resolve();
            window.speechSynthesis.speak(u);
          } catch (e) {
            resolve();
          }
        });
      }
      if (onDone && !this.dialogueCancelled) onDone();
    },

    // ---------- TTS：發音（Azure 優先，自動降級 Web Speech） ----------
    async speak(text, btnElement = null, options = {}) {
      if (!text) return;
      const slow = Boolean(options.slow);
      this.stopAll();

      if (btnElement) {
        btnElement.classList.add('animate-pulse', 'scale-105');
      }
      const cleanup = () => {
        if (btnElement) btnElement.classList.remove('animate-pulse', 'scale-105');
      };

      if (this.isAzureReady()) {
        try {
          await this.speakWithAzure(text, slow, cleanup);
          return;
        } catch (err) {
          console.warn('[Azure TTS fallback to WebSpeech]', err);
        }
      }
      this.speakWithWebSpeech(text, slow, cleanup);
    },

    async speakWithAzure(text, slow, onDone) {
      return this.speakWithAzureVoice(text, slow, this.config.voiceName, onDone);
    },

    async speakWithAzureVoice(text, slow, voiceName, onDone = () => {}) {
      const rateStr = slow ? '-28%' : '-8%';
      const activeVoice = voiceName || this.config.voiceName || 'en-US-JennyNeural';
      const cacheKey = `${activeVoice}|${rateStr}|${text}`;
      let audioUrl = this.audioCache.get(cacheKey);

      if (!audioUrl) {
        const escaped = text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&apos;');
        const ssml = `<speak version='1.0' xml:lang='en-US'><voice name='${activeVoice}'><prosody rate='${rateStr}'>${escaped}</prosody></voice></speak>`;
        const endpoint = `https://${this.config.region}.tts.speech.microsoft.com/cognitiveservices/v1`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Ocp-Apim-Subscription-Key': this.config.key,
            'Content-Type': 'application/ssml+xml',
            'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3'
          },
          body: ssml
        });
        if (!resp.ok) {
          throw new Error(`Azure TTS HTTP ${resp.status}`);
        }
        const blob = await resp.blob();
        audioUrl = URL.createObjectURL(blob);
        this.audioCache.set(cacheKey, audioUrl);
      }

      return new Promise((resolve, reject) => {
        const audio = new Audio(audioUrl);
        this.currentAudio = audio;
        audio.onended = () => { onDone(); resolve(); };
        audio.onerror = (e) => { onDone(); reject(e); };
        audio.play().catch(err => { onDone(); reject(err); });
      });
    },

    getBestWebSpeechVoice() {
      if (!this.voices || this.voices.length === 0) {
        if ('speechSynthesis' in window) this.voices = window.speechSynthesis.getVoices();
      }
      const preferred = [
        'Google US English',
        'Samantha',
        'Alex',
        'Microsoft Jenny Online (Natural)',
        'Microsoft Aria Online (Natural)',
        'Karen',
        'Daniel'
      ];
      for (const name of preferred) {
        const found = this.voices.find(v => v.name.includes(name));
        if (found) return found;
      }
      const enVoices = this.voices.filter(v => v.lang && v.lang.startsWith('en'));
      const clearVoice = enVoices.find(v => !v.name.includes('Desktop') && !v.name.includes('SAPI') && !v.name.includes('Zira') && !v.name.includes('David'));
      return clearVoice || enVoices[0] || null;
    },

    speakWithWebSpeech(text, slow, onDone) {
      if (!('speechSynthesis' in window)) {
        onDone();
        return;
      }
      try {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'en-US';
        const voice = this.getBestWebSpeechVoice();
        if (voice) utterance.voice = voice;
        utterance.rate = slow ? 0.68 : 0.92;
        utterance.pitch = 1.0;
        utterance.onend = onDone;
        utterance.onerror = onDone;
        window.speechSynthesis.speak(utterance);
      } catch (e) {
        onDone();
      }
    },

    async testAzureConnection(key, region, voiceName) {
      const ssml = `<speak version='1.0' xml:lang='en-US'><voice name='${voiceName || 'en-US-JennyNeural'}'>Connection successful! Ready for daily English practice.</voice></speak>`;
      const endpoint = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': key,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3'
        },
        body: ssml
      });
      if (!resp.ok) {
        throw new Error(`連線失敗 (HTTP ${resp.status})，請檢查 Speech Key 與 Region 是否正確。`);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      await audio.play().catch(() => {});
      return true;
    },

    // ---------- STT / 口說發音評分 ----------
    loadAzureSdk() {
      if (window.SpeechSDK) return Promise.resolve(window.SpeechSDK);
      if (this.azureSdkPromise) return this.azureSdkPromise;
      this.azureSdkPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = AZURE_SDK_CDN;
        script.async = true;
        script.onload = () => {
          if (window.SpeechSDK) resolve(window.SpeechSDK);
          else reject(new Error('Azure Speech SDK 載入失敗'));
        };
        script.onerror = () => reject(new Error('無法從 CDN 載入 Azure Speech SDK'));
        document.head.appendChild(script);
      });
      return this.azureSdkPromise;
    },

    hasWebSpeechRecognition() {
      return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
    },

    stopListening() {
      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
        try { this.mediaRecorder.stop(); } catch (e) {}
      }
      if (this.activeRecognizer) {
        try {
          if (typeof this.activeRecognizer.stop === 'function') this.activeRecognizer.stop();
          if (typeof this.activeRecognizer.close === 'function') this.activeRecognizer.close();
        } catch (e) {}
        this.activeRecognizer = null;
      }
    },

    async startWhisperRecording(referenceText, callbacks = {}) {
      const { onStart, onTranscribing, onResult, onError } = callbacks;
      this.stopAll();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
        if (onError) onError('此瀏覽器不支援麥克風錄音，請改用 Chrome / Safari 或切換瀏覽器語音。');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.mediaStream = stream;
        const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
          : (MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '');
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        this.mediaRecorder = recorder;
        const chunks = [];

        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };

        recorder.onstop = async () => {
          stream.getTracks().forEach(tr => tr.stop());
          this.mediaStream = null;
          this.mediaRecorder = null;

          if (chunks.length === 0) {
            if (onError) onError('未錄到音訊，請再試一次。');
            return;
          }
          if (onTranscribing) onTranscribing();
          try {
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            const ext = (recorder.mimeType || '').includes('mp4') ? '.m4a' : '.webm';
            const fd = new FormData();
            fd.append('audio', blob, `speech${ext}`);
            fd.append('reference_text', referenceText);

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 45000);
            const resp = await fetch('/api/speech/transcribe', { method: 'POST', body: fd, signal: ctrl.signal });
            clearTimeout(timer);
            if (!resp.ok) {
              const errData = await resp.json().catch(() => ({}));
              throw new Error(errData.detail || `HTTP ${resp.status}`);
            }
            const res = await resp.json();
            if (onResult) {
              onResult({
                engine: 'whisper',
                model: res.model || 'turbo',
                transcript: res.transcript,
                score: res.score,
                textScore: res.text_score,
                confidencePct: res.confidence_pct,
                clarityPct: res.clarity_pct,
                avgLogprob: res.avg_logprob,
                matchedWords: res.matched_words || []
              });
            }
          } catch (err) {
            if (onError) onError(`Whisper 辨識失敗：${err.message}`);
          }
        };

        recorder.start();
        if (onStart) onStart('whisper');
      } catch (err) {
        if (onError) onError('無法存取麥克風，請確認瀏覽器權限已開啟。');
      }
    },

    async startFreeWhisperRecording(languageHint = '', callbacks = {}) {
      const { onStart, onTranscribing, onResult, onError } = callbacks;
      this.stopAll();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
        if (onError) onError('此瀏覽器不支援麥克風錄音。');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.mediaStream = stream;
        const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
          : (MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '');
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        this.mediaRecorder = recorder;
        const chunks = [];

        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };

        recorder.onstop = async () => {
          stream.getTracks().forEach(tr => tr.stop());
          this.mediaStream = null;
          this.mediaRecorder = null;
          if (chunks.length === 0) {
            if (onError) onError('未錄到音訊，請再試一次。');
            return;
          }
          if (onTranscribing) onTranscribing();
          try {
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            const audioUrl = URL.createObjectURL(blob);
            const ext = (recorder.mimeType || '').includes('mp4') ? '.m4a' : '.webm';
            const fd = new FormData();
            fd.append('audio', blob, `free_test${ext}`);
            if (languageHint) fd.append('language_hint', languageHint);

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 45000);
            const resp = await fetch('/api/speech/free-test', { method: 'POST', body: fd, signal: ctrl.signal });
            clearTimeout(timer);
            if (!resp.ok) {
              const errData = await resp.json().catch(() => ({}));
              throw new Error(errData.detail || `HTTP ${resp.status}`);
            }
            const res = await resp.json();
            if (onResult) onResult({ ...res, audioUrl });
          } catch (err) {
            if (onError) onError(`Whisper 測試失敗：${err.message}`);
          }
        };

        recorder.start();
        if (onStart) onStart();
      } catch (err) {
        if (onError) onError('無法存取麥克風，請確認瀏覽器權限已開啟。');
      }
    },

    async startSpeakingEval(referenceText, callbacks = {}) {
      const { onStart, onInterim, onResult, onError } = callbacks;
      this.stopAll();
      this.stopListening();

      // 若已啟用 Azure，優先使用 Azure 發音評分 (Pronunciation Assessment)
      if (this.isAzureReady()) {
        try {
          const SpeechSDK = await this.loadAzureSdk();
          if (onStart) onStart('azure');
          const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(this.config.key, this.config.region);
          speechConfig.speechRecognitionLanguage = 'en-US';
          const audioConfig = SpeechSDK.AudioConfig.fromDefaultMicrophoneInput();
          const pronConfig = new SpeechSDK.PronunciationAssessmentConfig(
            referenceText,
            SpeechSDK.PronunciationAssessmentGradingSystem.HundredMark,
            SpeechSDK.PronunciationAssessmentGranularity.Word,
            true
          );
          const recognizer = new SpeechSDK.SpeechRecognizer(speechConfig, audioConfig);
          pronConfig.applyTo(recognizer);
          this.activeRecognizer = recognizer;

          recognizer.recognizeOnceAsync(
            (result) => {
              this.activeRecognizer = null;
              try { recognizer.close(); } catch (e) {}
              if (result.reason === SpeechSDK.ResultReason.RecognizedSpeech) {
                const pronResult = SpeechSDK.PronunciationAssessmentResult.fromResult(result);
                const transcript = result.text || '';
                const evalMatch = evaluateTranscriptMatch(referenceText, transcript);
                if (onResult) {
                  onResult({
                    engine: 'azure',
                    transcript,
                    score: Math.round(pronResult.pronunciationScore || evalMatch.score),
                    accuracyScore: Math.round(pronResult.accuracyScore || 0),
                    fluencyScore: Math.round(pronResult.fluencyScore || 0),
                    completenessScore: Math.round(pronResult.completenessScore || 0),
                    matchedWords: evalMatch.matchedWords
                  });
                }
              } else {
                if (onError) onError('沒有偵測到清晰的英文語音，請再試一次。');
              }
            },
            (err) => {
              this.activeRecognizer = null;
              try { recognizer.close(); } catch (e) {}
              if (onError) onError(`Azure 語音辨識錯誤：${err}`);
            }
          );
          return;
        } catch (err) {
          console.warn('[Azure STT fallback to Web Speech Recognition]', err);
        }
      }

      // 免費零設定：使用瀏覽器原生 Web Speech Recognition
      const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRecognition) {
        if (onError) {
          onError('您的瀏覽器目前不支援內建語音辨識（建議使用 Chrome / Edge，或使用下方「靜音自評跟讀」）。');
        }
        return;
      }

      try {
        const recognition = new SpeechRecognition();
        recognition.lang = 'en-US';
        recognition.interimResults = true;
        recognition.maxAlternatives = 5;
        recognition.continuous = false;
        this.activeRecognizer = recognition;

        let finalTranscript = '';
        let gotResult = false;

        recognition.onstart = () => {
          if (onStart) onStart('web');
        };

        recognition.onresult = (event) => {
          let interim = '';
          let bestAlt = '';
          let bestScore = -1;

          for (let i = event.resultIndex; i < event.results.length; i++) {
            const res = event.results[i];
            if (res.isFinal) {
              // 從多個候選辨識中挑與目標最接近的，降低口音誤判
              for (let k = 0; k < res.length; k++) {
                const cand = res[k].transcript;
                const s = evaluateTranscriptMatch(referenceText, cand).score;
                if (s > bestScore) {
                  bestScore = s;
                  bestAlt = cand;
                }
              }
              finalTranscript += (finalTranscript ? ' ' : '') + bestAlt;
            } else {
              interim += res[0].transcript;
            }
          }

          if (interim && onInterim) onInterim(interim);
          if (finalTranscript) {
            gotResult = true;
            const evalRes = evaluateTranscriptMatch(referenceText, finalTranscript);
            if (onResult) {
              onResult({
                engine: 'web',
                transcript: finalTranscript.trim(),
                score: evalRes.score,
                matchedWords: evalRes.matchedWords
              });
            }
          }
        };

        recognition.onerror = (event) => {
          this.activeRecognizer = null;
          const msgMap = {
            'not-allowed': '麥克風權限被拒絕，請在瀏覽器網址列允許麥克風，或改用「靜音自評跟讀」。',
            'no-speech': '沒有聽到聲音喔！請靠近麥克風再唸一次。',
            'audio-capture': '找不到可用的麥克風裝置。',
            'network': '瀏覽器語音辨識需要網路連線。'
          };
          if (onError) onError(msgMap[event.error] || `語音辨識中止 (${event.error})`);
        };

        recognition.onend = () => {
          this.activeRecognizer = null;
          if (!gotResult && finalTranscript) {
            const evalRes = evaluateTranscriptMatch(referenceText, finalTranscript);
            if (onResult) {
              onResult({
                engine: 'web',
                transcript: finalTranscript.trim(),
                score: evalRes.score,
                matchedWords: evalRes.matchedWords
              });
            }
          }
        };

        recognition.start();
      } catch (err) {
        if (onError) onError('啟動麥克風失敗，請確認瀏覽器權限。');
      }
    }
  };

  global.soundFx = soundFx;
  global.speechEngine = speechEngine;
  global.evaluateTranscriptMatch = evaluateTranscriptMatch;
})(window);
