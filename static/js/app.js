// =========================================================================
// EchoRecall · AI 記憶曲線單字鍛鍊（去識別化公開展示版）
// =========================================================================
(function (global) {
  const USER_ID_KEY = 'lexipulse_anon_uid';

  const WEEKLY_DAYS = [
    { day: 1, tag: 'Day 1 · 週一', title: '詞義速配與認識', subtitle: '看字選義、配對練習，先建立第一印象', skills: ['讀', '聽'], estMinutes: '10 分鐘' },
    { day: 2, tag: 'Day 2 · 週二', title: '聽力對話與辨音', subtitle: '多國口音雙人對話＋聽音選義，練出反應力', skills: ['聽', '讀'], estMinutes: '12 分鐘' },
    { day: 3, tag: 'Day 3 · 週三', title: '口說跟讀練習', subtitle: '跟著唸出單字與例句，即時檢查發音清楚度', skills: ['說', '聽'], estMinutes: '12 分鐘' },
    { day: 4, tag: 'Day 4 · 週四', title: '音節拼組與聽寫', subtitle: '拆解字母方塊＋聽發音拼寫，記牢拼字', skills: ['寫', '聽'], estMinutes: '12 分鐘' },
    { day: 5, tag: 'Day 5 · 週五', title: '語境填空與重組', subtitle: '把單字放進真實句子裡填空與排列語序', skills: ['讀', '寫'], estMinutes: '14 分鐘' },
    { day: 6, tag: 'Day 6 · 週六', title: '無提示盲測拼寫', subtitle: '不看選項直接回想並拼出正確詞形', skills: ['讀', '寫', '說'], estMinutes: '14 分鐘' },
    { day: 7, tag: 'Day 7 · 週日', title: '本週綜合總複習', subtitle: '聽說讀寫全混合，順便複習快忘記的字', skills: ['聽', '說', '讀', '寫'], estMinutes: '15 分鐘' }
  ];

  const SKILL_PILL = {
    '聽': 'bg-sky-50 text-sky-700 border-sky-200',
    '說': 'bg-violet-50 text-violet-700 border-violet-200',
    '讀': 'bg-teal-50 text-teal-700 border-teal-200',
    '寫': 'bg-amber-50 text-amber-700 border-amber-200'
  };

  const MODE_SKILL_MAP = {
    en_to_zh: '讀', zh_to_en: '讀', match_pairs: '讀', en_clue_pick: '讀',
    sentence_cloze: '讀', blind_recall: '讀',
    listen_pick: '聽', listen_sentence_pick: '聽', listening_dialogue: '聽',
    speak_word: '說', speak_sentence: '說',
    letter_scramble: '寫', dictation_spell: '寫', sentence_builder: '寫', mini_write: '寫'
  };

  function readLegacyUserId() {
    try {
      return localStorage.getItem(USER_ID_KEY) || null;
    } catch (e) {
      return null;
    }
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function escapeJs(str) {
    return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, ' ');
  }

  class EchoRecallApp {
    constructor() {
      this.userId = '';
      this.tracks = {};
      this.dialogues = [];
      this.reviewSummary = { total_words: 120, learned_count: 0, due_count: 0, weak_count: 0 };
      this.progress = { completed_days: {}, today_units: 0, total_xp: 0, streak: 0 };
      this.mlSummary = null;
      this.activeStrategy = { id: 'balanced', title: '均衡實戰模式', target_retention: 0.80 };
      this.speakingEnginePref = 'web'; // 'web' | 'azure'
      this.lastSpeechConfidence = null;

      this.currentTrackId = 'gov_real';
      this.currentWeek = 1;
      this.currentScreen = 'study';
      this.lexiconTab = 'currentWeek';

      this.activeSession = null;
      this.quizQueue = [];
      this.currentQuizIndex = 0;
      this.isAnswerSubmitted = false;
      this.selectedOptionIndex = null;
      this.correctCountInSession = 0;
      this.sessionStartTime = null;
      this.questionStartTime = null;
      this.sessionTimerInterval = null;
      this.retriedWordIds = new Set();

      this.matchSelectedLeft = null;
      this.matchSelectedRight = null;
      this.matchedPairsCount = 0;
      this.totalPairsToMatch = 0;
      this.scrambleChunks = [];
      this.scrambleSelectedIndices = [];
      this.builderTokens = [];
      this.builderSelectedIndices = [];
      this.isRecording = false;

      this.init();
    }

    async ensureSession() {
      const legacyUid = readLegacyUserId();
      let clientTz = 'Asia/Taipei';
      try { clientTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Taipei'; } catch (e) {}
      const resp = await fetch('/api/session/init', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legacy_user_id: legacyUid, timezone: clientTz })
      });
      if (!resp.ok) {
        throw new Error(`工作階段初始化失敗 (HTTP ${resp.status})`);
      }
      const data = await resp.json();
      this.userId = data.user_id || '';
      if (this.userId) {
        try { localStorage.setItem(USER_ID_KEY, this.userId); } catch (e) {}
      }
      return this.userId;
    }

    async apiFetch(url, options = {}, _retried = false) {
      const headers = { ...(options.headers || {}) };
      const resp = await fetch(url, { ...options, credentials: 'same-origin', headers });
      if (resp.status === 401 && !_retried) {
        await this.ensureSession();
        return this.apiFetch(url, options, true);
      }
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.detail || `HTTP ${resp.status}`);
      }
      return resp.json();
    }

    async exportCsvDataset() {
      try {
        const resp = await fetch('/api/export/csv', { credentials: 'same-origin' });
        if (!resp.ok) {
          throw new Error(`匯出失敗 (HTTP ${resp.status})`);
        }
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `echorecall_dataset_${this.userId || 'session'}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.showToast('已匯出匿名學習特徵集 CSV', 'success');
      } catch (err) {
        this.showToast(err.message || '匯出 CSV 失敗', 'error');
      }
    }

    showToast(message, type = 'info') {
      const container = document.getElementById('toastContainer');
      if (!container) return;
      const styles = {
        success: 'bg-teal-900 text-white border-teal-700',
        error: 'bg-rose-900 text-white border-rose-700',
        warning: 'bg-amber-900 text-white border-amber-700',
        info: 'bg-slate-900 text-white border-slate-700'
      };
      const el = document.createElement('div');
      el.className = `pointer-events-auto px-4 py-2.5 rounded-xl border text-xs font-semibold shadow-lg transition-all ${styles[type] || styles.info}`;
      el.textContent = message;
      container.appendChild(el);
      setTimeout(() => {
        el.style.opacity = '0';
        setTimeout(() => el.remove(), 250);
      }, 3200);
    }

    showConfirm(title, message, onConfirm) {
      const modal = document.getElementById('confirmModal');
      const titleEl = document.getElementById('confirmModalTitle');
      const msgEl = document.getElementById('confirmModalMsg');
      const okBtn = document.getElementById('confirmModalOkBtn');
      const cancelBtn = document.getElementById('confirmModalCancelBtn');
      if (!modal || !okBtn || !cancelBtn) {
        if (onConfirm) onConfirm();
        return;
      }
      if (titleEl) titleEl.textContent = title;
      if (msgEl) msgEl.textContent = message;
      const close = () => modal.classList.add('hidden');
      cancelBtn.onclick = close;
      okBtn.onclick = () => { close(); if (onConfirm) onConfirm(); };
      modal.classList.remove('hidden');
      okBtn.focus();
    }

    confirmExitQuiz() {
      this.showConfirm(
        '確定要離開本次訓練？',
        '目前已經作答的題目都已即時寫入 AI 記憶模型，但本單元尚未結算經驗值。確定要返回主畫面嗎？',
        () => this.showScreen('study')
      );
    }

    async init() {
      const hideSplash = () => {
        const sp = document.getElementById('appSplashScreen');
        if (!sp || sp.dataset.hidden) return;
        sp.dataset.hidden = '1';
        sp.classList.add('opacity-0', 'pointer-events-none');
        setTimeout(() => sp.remove(), 320);
      };
      setTimeout(hideSplash, 2500);
      speechEngine.init();
      this.bindKeyboard();
      try {
        await this.ensureSession();
        await this.fetchBootstrap();
        this.updateAzureBadge();
        this.showScreen('study');
      } finally {
        setTimeout(hideSplash, 250);
      }
    }

    bindKeyboard() {
      document.addEventListener('keydown', (e) => {
        if (this.currentScreen !== 'quiz') return;
        const activeTag = document.activeElement?.tagName;
        if (e.key === 'Enter' && !e.shiftKey) {
          const okShown = !document.getElementById('bannerSuccess').classList.contains('hidden');
          const errShown = !document.getElementById('bannerError').classList.contains('hidden');
          if (okShown || errShown) {
            e.preventDefault();
            this.nextQuizQuestion();
            return;
          }
          const btnCheck = document.getElementById('btnCheckAnswer');
          if (btnCheck && !btnCheck.disabled && !document.getElementById('quizDefaultFooter').classList.contains('hidden')) {
            if (activeTag !== 'TEXTAREA') {
              e.preventDefault();
              this.checkCurrentAnswer();
            }
          }
        }
      });
    }

    async fetchBootstrap() {
      const data = await this.apiFetch('/api/bootstrap');
      this.tracks = data.tracks || {};
      this.me = data.me || { tier: 'silver', tier_label: '銀', weekly_pace: 10, allowed_paces: [10], points_balance: 0 };
      this.dialogues = data.dialogues || [];
      this.reviewSummary = data.review_summary || this.reviewSummary;
      this.progress = data.progress || this.progress;
      this.mlSummary = data.ml_summary || null;
      if (data.active_strategy) this.activeStrategy = data.active_strategy;
      if (!this.tracks[this.currentTrackId]) {
        this.currentTrackId = Object.keys(this.tracks)[0] || 'gov_real';
      }
      if (data.user_id) this.userId = data.user_id;
      const uidEl = document.getElementById('anonSessionLabel');
      if (uidEl) uidEl.innerText = `學習檔案編號：${this.userId}`;

      if (!this._didAutoSelectWeek) {
        this._didAutoSelectWeek = true;
        this.currentWeek = this.findFirstIncompleteWeek();
      }
      this.renderTopMetrics();
      this.renderStudyDashboard();
      this.scheduleDailyReminderTimer();
    }

    findFirstIncompleteWeek(trackId = this.currentTrackId) {
      const total = this.getTotalWeeks(trackId);
      for (let w = 1; w <= total; w++) {
        let done = 0;
        for (let d = 1; d <= 7; d++) {
          if (this.getCompletedDayRecord(d, w, trackId)) done++;
        }
        if (done < 7) return w;
      }
      return total;
    }

    async resetDemoSession() {
      this.showConfirm(
        '重置學習進度',
        '確定要清空目前匿名工作階段的所有練習紀錄、等級與模型權重，重新開始嗎？',
        async () => {
          await this.apiFetch('/api/session/reset', { method: 'POST' });
          await this.fetchBootstrap();
          if (this.currentScreen === 'analytics') await this.loadAndRenderAnalytics();
          if (this.currentScreen === 'lexicon') this.renderLexiconGrid();
          soundFx.playPop();
          this.showToast('已重置目前工作階段的學習進度', 'info');
        }
      );
    }

    getCurrentTrack() { return this.tracks[this.currentTrackId] || Object.values(this.tracks)[0]; }
    getCompletedDayRecord(dayNum, week = this.currentWeek, trackId = this.currentTrackId) {
      const map = this.progress?.completed_days || {};
      const curPaceKey = `${trackId}-p${this.me?.weekly_pace || 10}-w${week}-d${dayNum}`;
      if (map[curPaceKey]) return map[curPaceKey];
      for (const [k, rec] of Object.entries(map)) {
        if (rec && rec.track === trackId && Number(rec.week) === Number(week) && Number(rec.day) === Number(dayNum)) {
          return rec;
        }
        if (new RegExp(`^${trackId}-(?:p\\d+-)?w${week}-d${dayNum}$`).test(k)) {
          return rec;
        }
      }
      return null;
    }
    getWeekEffectivePace(week = this.currentWeek, trackId = this.currentTrackId) {
      for (let d = 1; d <= 7; d++) {
        const rec = this.getCompletedDayRecord(d, week, trackId);
        if (rec && rec.pace) return Number(rec.pace);
      }
      return Number(this.me?.weekly_pace || this.getCurrentTrack()?.wordsPerWeek || 10);
    }
    getWeekSchedule(trackId = this.currentTrackId) {
      const t = this.tracks[trackId];
      if (!t || !t.words.length) return [];
      const schedule = [];
      let offset = 0;
      let w = 1;
      while (offset < t.words.length && w <= 50) {
        const per = Math.max(1, this.getWeekEffectivePace(w, trackId));
        schedule.push({ week: w, pace: per, words: t.words.slice(offset, offset + per) });
        offset += per;
        w++;
      }
      return schedule;
    }
    getTotalWeeks(trackId = this.currentTrackId) {
      return Math.max(1, this.getWeekSchedule(trackId).length);
    }
    getWeekWords(week = this.currentWeek, trackId = this.currentTrackId) {
      const entry = this.getWeekSchedule(trackId).find(item => item.week === Number(week));
      return entry ? entry.words : [];
    }
    getDayKey(dayNum, week = this.currentWeek, trackId = this.currentTrackId) {
      const pace = this.getWeekEffectivePace(week, trackId);
      return `${trackId}-p${pace}-w${week}-d${dayNum}`;
    }
    isDayCompleted(dayNum) { return Boolean(this.getCompletedDayRecord(dayNum, this.currentWeek, this.currentTrackId)); }
    getRecommendedDay() { for (let d = 1; d <= 7; d++) if (!this.isDayCompleted(d)) return d; return 7; }
    shuffleArray(arr) {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    }
    speakWord(text, btnEl = null, slow = false) { if (text) speechEngine.speak(text, btnEl, { slow }); }

    showScreen(name) {
      speechEngine.stopAll();
      speechEngine.stopListening();
      this.stopSessionTimer();
      ['screenStudy', 'screenAnalytics', 'screenLexicon', 'screenGuide', 'screenQuiz', 'screenVictory', 'screenProfile'].forEach(id => {
        document.getElementById(id)?.classList.add('hidden');
      });
      const map = { study: 'screenStudy', analytics: 'screenAnalytics', lexicon: 'screenLexicon', guide: 'screenGuide', quiz: 'screenQuiz', victory: 'screenVictory', profile: 'screenProfile' };
      document.getElementById(map[name])?.classList.remove('hidden');

      // 練習時隱藏底部 Tab Bar 與頂部列，提供全螢幕沉浸體驗
      const tabBar = document.getElementById('mobileTabBar');
      const topHeader = document.getElementById('appTopHeader');
      if (tabBar) tabBar.classList.toggle('hidden', name === 'quiz');
      if (topHeader) topHeader.classList.toggle('hidden', name === 'quiz');

      ['study', 'analytics', 'lexicon', 'profile'].forEach(tab => {
        const btn = document.getElementById(`navTab_${tab}`);
        if (!btn) return;
        const active = tab === name || (tab === 'profile' && name === 'guide');
        if (active) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
        btn.className = active
          ? 'min-h-[52px] flex flex-col items-center justify-center gap-0.5 rounded-xl bg-[#ECF5F1] text-[#1E5B47] font-bold text-xs transition'
          : 'min-h-[52px] flex flex-col items-center justify-center gap-0.5 rounded-xl text-stone-500 hover:bg-stone-100 font-semibold text-xs transition';
      });

      this.currentScreen = name;
      if (name === 'study') this.renderStudyDashboard();
      if (name === 'analytics' || name === 'guide') this.loadAndRenderAnalytics();
      if (name === 'lexicon') this.renderLexiconGrid();
      if (name === 'profile') this.loadAndRenderProfile();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    selectTrack(trackId) {
      if (!this.tracks[trackId]) return;
      soundFx.playPop();
      this.currentTrackId = trackId;
      this.currentWeek = 1;
      this.renderStudyDashboard();
    }

    selectWeek(weekNum) {
      soundFx.playPop();
      this.currentWeek = Math.max(1, Math.min(this.getTotalWeeks(), Number(weekNum)));
      this.renderStudyDashboard();
    }

    renderTopMetrics() {
      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.innerText = v; };
      const rewards = this.progress.rewards || {
        level: 1, current_level_xp: 0, next_level_xp: 150, level_progress_pct: 0,
        available_passes: 0, rested_today: false, points_balance: 0
      };
      const me = this.me || { tier: 'silver', tier_label: '銀', weekly_pace: 10, allowed_paces: [10], points_balance: rewards.points_balance || 0 };
      setTxt('topStreak', this.progress.streak || 0);
      setTxt('topTotalXp', this.progress.total_xp || 0);
      setTxt('topLevel', rewards.level);
      setTxt('topRestPasses', rewards.available_passes);
      setTxt('topTierText', me.tier_label || '銀');
      const tierBadge = document.getElementById('topTierBadge');
      if (tierBadge) {
        tierBadge.classList.remove('tier-silver', 'tier-gold', 'tier-platinum');
        tierBadge.classList.add(`tier-${me.tier || 'silver'}`);
      }
      const curPace = Number(me.weekly_pace || 10);
      const pendingPace = me.pending_weekly_pace ? Number(me.pending_weekly_pace) : null;
      const hasPendingPace = pendingPace && pendingPace !== curPace;
      setTxt('studyPaceBtnLabel', hasPendingPace ? `${curPace}→${pendingPace}字` : `${curPace}字/週期`);
      setTxt('heroPaceSummary', hasPendingPace
        ? `本週期 ${curPace} 字（下個週期改為 ${pendingPace} 字）`
        : `每週期 ${curPace} 字 · 聽說讀寫循環`);
      const blindBtn = document.getElementById('btnWeekBlindTest');
      if (blindBtn) blindBtn.innerText = `${me.weekly_pace || 10}字盲測`;
      const lexWeekBtn = document.getElementById('lexTab_currentWeek');
      if (lexWeekBtn) lexWeekBtn.innerText = `本週 ${me.weekly_pace || 10} 字`;

      const goalPill = document.getElementById('topGoalPill');
      if (goalPill) {
        if ((this.progress.today_units || 0) >= 1) {
          goalPill.className = 'hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-teal-50 border border-teal-200 text-teal-800 font-semibold text-xs whitespace-nowrap';
          goalPill.innerHTML = `<span class="w-2 h-2 rounded-full bg-teal-500"></span><span>今日達標 (${this.progress.today_units} 單元)</span>`;
        } else if (rewards.rested_today) {
          goalPill.className = 'hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 font-semibold text-xs whitespace-nowrap';
          goalPill.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-500"></span><span>今日休息保護中</span>`;
        } else {
          goalPill.className = 'hidden md:flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-100 border border-slate-200 text-slate-700 font-semibold text-xs whitespace-nowrap';
          goalPill.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-500"></span><span>今日進度 0 / 1 單元</span>`;
        }
      }

      setTxt('rewardLevelBadge', `Lv.${rewards.level}`);
      const needMore = Math.max(0, rewards.next_level_xp - rewards.current_level_xp);
      setTxt('rewardXpText', `${rewards.current_level_xp} / ${rewards.next_level_xp} XP（再 ${needMore} XP 升級）`);
      const xpBar = document.getElementById('rewardXpBar');
      if (xpBar) xpBar.style.width = `${Math.min(100, rewards.level_progress_pct || 0)}%`;
      setTxt('rewardPassesCount', rewards.available_passes);

      const restBtn = document.getElementById('btnUseRestPass');
      if (restBtn) {
        if (rewards.rested_today) {
          restBtn.disabled = true;
          restBtn.innerText = '✓ 今日已休息保護';
        } else if ((this.progress.today_units || 0) > 0) {
          restBtn.disabled = true;
          restBtn.innerText = '今日已達標免用券';
        } else if (rewards.available_passes <= 0) {
          restBtn.disabled = true;
          restBtn.innerText = '🎟️ 尚無休息券';
        } else {
          restBtn.disabled = false;
          restBtn.innerText = '🎟️ 使用休息一天';
        }
      }
    }

    async useRestDayPass() {
      soundFx.playPop();
      try {
        const res = await this.apiFetch('/api/rewards/use-rest-day', { method: 'POST' });
        if (res.progress) this.progress = res.progress;
        soundFx.playVictory();
        this.renderTopMetrics();
        this.showToast('已使用 1 張休息一天券，今日連勝受到保護！', 'success');
      } catch (err) {
        this.showToast(err.message || '目前無法使用休息券', 'warning');
      }
    }

    renderStudyDashboard() {
      const track = this.getCurrentTrack();
      if (!track) return;
      const weekWords = this.getWeekWords();
      const recDay = this.getRecommendedDay();
      const recMeta = WEEKLY_DAYS[recDay - 1];
      let doneCount = 0;
      for (let d = 1; d <= 7; d++) if (this.isDayCompleted(d)) doneCount++;

      document.getElementById('trackSwitcher').innerHTML =
        Object.values(this.tracks).map(t => {
          const active = t.id === this.currentTrackId;
          return `<button type="button" onclick="app.selectTrack('${t.id}')" class="min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-semibold transition border whitespace-nowrap ${
            active ? 'bg-[#1F1C18] text-[#FAF6F0] border-[#1F1C18] shadow-xs' : 'bg-white text-stone-700 border-[#E5DCCD] hover:border-[#1E5B47]'
          }">${escapeHtml(t.shortName)} <span class="ml-0.5 opacity-75">(${t.words.length}字)</span></button>`;
        }).join('');

      let wHtml = '';
      for (let w = 1; w <= this.getTotalWeeks(); w++) {
        const active = w === this.currentWeek;
        let wDone = 0;
        for (let d = 1; d <= 7; d++) if (this.getCompletedDayRecord(d, w)) wDone++;
        wHtml += `<button onclick="app.selectWeek(${w})" class="px-3 py-1.5 rounded-lg text-xs font-semibold transition border shrink-0 ${
          active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200 hover:border-indigo-300'
        }">Week ${w} · ${wDone}/7</button>`;
      }
      document.getElementById('weekSelector').innerHTML = wHtml;

      document.getElementById('heroTrackTitle').innerText = `${track.name} · 第 ${this.currentWeek} 週`;
      document.getElementById('heroTrackDesc').innerText = track.description;
      document.getElementById('heroProgressLabel').innerText = `本週完成 ${doneCount} / 7 天`;
      document.getElementById('heroProgressBar').style.width = `${Math.round((doneCount / 7) * 100)}%`;

      const cta = document.getElementById('btnHeroStartToday');
      cta.onclick = () => this.startWeeklyDay(recDay);
      cta.innerText = `開始今日單元：${recMeta.tag}「${recMeta.title}」→`;

      // 記憶狀態摘要（白話文顯示）
      const activeModelLabel = '個人化記憶排程';
      const activeBadgeEl = document.getElementById('aiActiveModelBadge');
      if (activeBadgeEl) activeBadgeEl.innerText = activeModelLabel;
      const aiCardModelEl = document.getElementById('aiCardModelName');
      if (aiCardModelEl) aiCardModelEl.innerText = activeModelLabel;
      document.getElementById('aiTotalWords').innerText = this.reviewSummary.total_words;
      document.getElementById('aiLearnedWords').innerText = this.reviewSummary.learned_count;
      document.getElementById('aiDueWords').innerText = this.reviewSummary.due_count;
      document.getElementById('mlModelSamples').innerText = this.mlSummary ? this.mlSummary.real_samples : 0;
      const urgentHintEl = document.getElementById('aiCardUrgentHint');
      if (urgentHintEl) {
        const urgentList = this.reviewSummary?.urgent_words || [];
        if (urgentList.length > 0) {
          const topPreview = urgentList.slice(0, 2).map(u => `「${escapeHtml(u.word)}」(剩 ${Math.round((u.predicted_recall || 0.5) * 100)}%)`).join('、');
          urgentHintEl.innerHTML = `目前推導出 ${this.reviewSummary.due_count} 個字快掉出記憶區（例如 ${topPreview}），現在複習 1 次就能把它們救回長期記憶！<strong id="aiCardModelName" class="hidden"></strong>`;
        } else {
          urgentHintEl.innerHTML = `目前記憶狀態很穩！系統會持續追蹤每個字的保留率，快忘記時就會優先排進這裡。<strong id="aiCardModelName" class="hidden"></strong>`;
        }
      }

      document.getElementById('weekWordsPreview').innerHTML = weekWords.map(w => {
        const pct = Math.round((w.predicted_recall || 0.5) * 100);
        const dot = w.total_reviews === 0 ? 'bg-slate-300' : (pct >= 80 ? 'bg-teal-500' : 'bg-amber-500');
        const shortZh = w.zh.split('；')[0];
        return `<button type="button" onclick="app.speakWord('${escapeJs(w.word)}', this)" title="${escapeHtml(w.word)}：${escapeHtml(w.zh)}（AI 預測保留率 ${pct}%）" class="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-50 hover:bg-indigo-50 border border-slate-200 hover:border-indigo-300 text-xs flex items-center gap-2 transition max-w-full">
          <span class="w-2 h-2 rounded-full shrink-0 ${dot}"></span>
          <span class="font-bold text-slate-900 whitespace-nowrap">${escapeHtml(w.word)}</span>
          <span class="text-slate-500 max-w-[130px] truncate">${escapeHtml(shortZh)}</span>
        </button>`;
      }).join('');

      // 溫暖人性化鼓勵橫幅（依今日鍛鍊量、連勝與本週進度給予情緒價值與適度休息提醒）
      const coachBanner = document.getElementById('studyCoachBanner');
      const pace = this.getWeekEffectivePace(this.currentWeek, this.currentTrackId);
      const echoKey = `${this.currentTrackId}:p${pace}:w${this.currentWeek}`;
      const echoClaimed = (this.progress.claimed_echo_weeks || []).includes(echoKey);
      const todayUnits = Number(this.progress.today_units || 0);
      const streak = Number(this.progress.streak || 0);
      const gapDays = Number(this.progress.days_since_last_practice || 0);
      if (coachBanner) {
        if (gapDays >= 7 && todayUnits === 0) {
          coachBanner.className = 'rounded-xl bg-[#ECF5F1] border border-[#1E5B47]/50 px-3.5 py-2.5 text-xs text-[#174939] leading-relaxed font-medium';
          coachBanner.innerText = `🌱 好久不見！距離上次鍛鍊已過 ${gapDays} 天，久沒練會淡忘很正常。先點下方「暖身回魂複習」用 10 個字找回手感，不急著一次背太多！`;
        } else if (todayUnits >= 4) {
          coachBanner.className = 'rounded-xl bg-[#FDF2EE] border border-[#F2C7B7] px-3.5 py-2.5 text-xs text-[#A64526] leading-relaxed font-medium';
          coachBanner.innerText = `🌙 今天已經鍛鍊 ${todayUnits} 個單元了，超有毅力！大腦需要適度休息才能把記憶存進長期區，明天再回來聽見更清晰的回音吧。`;
        } else if (doneCount === 7 && !echoClaimed) {
          coachBanner.className = 'rounded-xl bg-[#FDF2EE] border border-[#F2C7B7] px-3.5 py-2.5 text-xs text-[#A64526] leading-relaxed font-semibold';
          coachBanner.innerText = '🎉 太棒了！本週 7 天聲波路徑全數打通，快滑到最下方開啟「週回音寶箱」領取專屬獎勵！';
        } else if (todayUnits >= 2) {
          coachBanner.className = 'rounded-xl bg-[#ECF5F1] border border-[#B7D7CA] px-3.5 py-2.5 text-xs text-[#174939] leading-relaxed font-medium';
          coachBanner.innerText = `🔥 手感正熱！今天已推進 ${todayUnits} 個單元，每一道聲波都在幫你把單字刻進長期記憶！`;
        } else if (todayUnits === 1) {
          coachBanner.className = 'rounded-xl bg-[#ECF5F1] border border-[#B7D7CA] px-3.5 py-2.5 text-xs text-[#174939] leading-relaxed font-medium';
          coachBanner.innerText = '✨ 今日鍛鍊已達標！如果還有餘裕，多練 1～2 個單元還能領取額外加碼獎勵喔。';
        } else if (streak >= 3) {
          coachBanner.className = 'rounded-xl bg-[#ECF5F1] border border-[#B7D7CA] px-3.5 py-2.5 text-xs text-[#174939] leading-relaxed font-medium';
          coachBanner.innerText = `🌊 已經連續鍛鍊 ${streak} 天了，節奏很穩！今天只需 10 分鐘，就能讓記憶聲波繼續傳下去。`;
        } else {
          coachBanner.className = 'rounded-xl bg-[#ECF5F1] border border-[#B7D7CA] px-3.5 py-2.5 text-xs text-[#174939] leading-relaxed font-medium';
          coachBanner.innerText = '👋 歡迎回來！不用追求一次完美，點開下一個聲波節點，讓今天的單字留下第一道回音吧。';
        }
      }

      const urgentCard = document.getElementById('urgentReviewCard');
      const dueCount = Number(this.reviewSummary?.due_count || 0);
      const targetBatch = Number(this.me?.weekly_pace || 10);
      if (urgentCard) {
        // 若已久未練習（>= 7 天）且有學過易忘字，提供 10 字輕量暖身回魂複習；否則需累積達每週字數門檻（10/20/30）才觸發預警
        if (gapDays >= 7 && dueCount > 0) {
          const warmupCount = Math.min(10, Math.max(4, dueCount));
          urgentCard.classList.remove('hidden');
          const badge = document.getElementById('urgentReviewBadge');
          if (badge) badge.innerText = `回歸暖身`;
          const desc = document.getElementById('urgentReviewDesc');
          if (desc) desc.innerText = `距離上次鍛鍊已過 ${gapDays} 天，系統幫您挑出最需要救回的 ${warmupCount} 個單字做輕量暖身，完成後可直接抵今天進度！`;
          const pillsBox = document.getElementById('urgentWordsPills');
          const urgentList = this.reviewSummary?.urgent_words || [];
          if (pillsBox) {
            pillsBox.innerHTML = urgentList.map(u => {
              const pct = Math.round((u.predicted_recall || 0.5) * 100);
              return `<span class="px-2.5 py-1 rounded-lg bg-white border border-[#F2C7B7] text-xs font-semibold text-stone-800">${escapeHtml(u.word)} <span class="text-[#C45733] font-bold">${pct}%</span></span>`;
            }).join('');
          }
          const btn = document.getElementById('btnUrgentReviewStart');
          if (btn) {
            btn.onclick = () => this.startAiSmartReview(warmupCount, true);
            btn.innerText = `🌱 輕量暖身複習 ${warmupCount} 個易忘字（抵今日進度）→`;
          }
        } else if (dueCount >= targetBatch) {
          urgentCard.classList.remove('hidden');
          const badge = document.getElementById('urgentReviewBadge');
          if (badge) badge.innerText = `${dueCount} 字`;
          const desc = document.getElementById('urgentReviewDesc');
          if (desc) desc.innerText = `系統偵測到已有 ${dueCount} 個單字到達記憶警戒線（達您設定的 ${targetBatch} 字門檻）。完成這組急救複習，就能直接抵今天的鍛鍊進度！`;
          const pillsBox = document.getElementById('urgentWordsPills');
          const urgentList = this.reviewSummary?.urgent_words || [];
          if (pillsBox) {
            pillsBox.innerHTML = urgentList.map(u => {
              const pct = Math.round((u.predicted_recall || 0.5) * 100);
              return `<span class="px-2.5 py-1 rounded-lg bg-white border border-[#F2C7B7] text-xs font-semibold text-stone-800">${escapeHtml(u.word)} <span class="text-[#C45733] font-bold">${pct}%</span></span>`;
            }).join('');
          }
          const btn = document.getElementById('btnUrgentReviewStart');
          if (btn) {
            btn.onclick = () => this.startAiSmartReview(targetBatch, true);
            btn.innerText = `⚡ 優先複習 ${targetBatch} 個易忘字（抵今日進度）→`;
          }
        } else {
          urgentCard.classList.add('hidden');
        }
      }

      // 聲波傳送路徑（蜿蜒 S 型節點地圖 ＋ 終點週回音寶箱）
      const dayIcons = ['🎧', '🗣️', '🎤', '✍️', '🧩', '⚡', '🏆'];
      const waveOffsets = [0, -36, -46, 0, 36, 46, 0];
      const nodesHtml = WEEKLY_DAYS.map((d, idx) => {
        const done = this.isDayCompleted(d.day);
        const rec = d.day === recDay && !done;
        const record = this.getCompletedDayRecord(d.day, this.currentWeek, this.currentTrackId);
        const offset = waveOffsets[idx] || 0;
        const pills = d.skills.map(s => `<span class="px-1.5 py-0.5 rounded border text-[10px] font-semibold ${SKILL_PILL[s]}">${s}</span>`).join('');
        const circleCls = done
          ? 'bg-[#1E5B47] text-white border-[#174939] shadow-md'
          : rec
            ? 'bg-[#C45733] text-white border-[#A64526] shadow-lg echo-node-active'
            : 'bg-[#FFFDF9] text-stone-700 border-2 border-dashed border-[#D6CBB8]';
        const connector = idx < WEEKLY_DAYS.length - 1
          ? `<div class="flex justify-center py-0.5"><div class="h-7 border-l-2 border-dashed ${done ? 'border-[#1E5B47]' : 'border-[#D6CBB8]'}"></div></div>`
          : `<div class="flex justify-center py-0.5"><div class="h-7 border-l-2 border-dashed ${doneCount === 7 ? 'border-[#C45733]' : 'border-[#D6CBB8]'}"></div></div>`;
        return `
          <div class="flex flex-col items-center">
            <button type="button" onclick="app.startWeeklyDay(${d.day})" style="transform: translateX(${offset}px);" class="group flex items-center gap-3 max-w-[300px] w-full text-left transition active:scale-[0.98]">
              <div class="relative shrink-0">
                ${rec ? '<span class="absolute -top-5 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-full bg-[#1F1C18] text-[#FAF6F0] text-[10px] font-bold whitespace-nowrap shadow-sm">▶ 下一站</span>' : ''}
                <div class="w-16 h-16 rounded-full border-2 flex flex-col items-center justify-center transition group-hover:scale-105 ${circleCls}">
                  <span class="text-xl leading-none">${done ? '✓' : dayIcons[idx]}</span>
                  <span class="text-[10px] font-bold mt-0.5 opacity-90">D${d.day}</span>
                </div>
              </div>
              <div class="flex-1 min-w-0 editorial-card rounded-2xl px-3.5 py-2.5 ${rec ? 'border-[#C45733] bg-[#FDF2EE]/50' : done ? 'border-[#B7D7CA] bg-[#ECF5F1]/40' : ''}">
                <div class="flex items-center justify-between gap-1.5">
                  <span class="font-serif font-bold text-sm text-stone-900 truncate">${d.title}</span>
                  ${done && record ? `<span class="text-[10px] font-bold text-[#1E5B47] shrink-0">${record.accuracy}%</span>` : `<span class="text-[10px] text-stone-400 shrink-0">${d.estMinutes}</span>`}
                </div>
                <div class="flex items-center justify-between gap-1.5 mt-1">
                  <div class="flex items-center gap-1">${pills}</div>
                  <span class="text-[11px] font-semibold ${rec ? 'text-[#C45733]' : 'text-[#1E5B47]'} whitespace-nowrap">${done ? '重聽回音' : rec ? '開始鍛鍊' : '預習'}</span>
                </div>
              </div>
            </button>
            ${connector}
          </div>`;
      }).join('');

      const echoChestHtml = `
        <div class="flex flex-col items-center pt-1">
          <button type="button" onclick="app.claimWeeklyEcho()" ${echoClaimed ? 'disabled' : ''} class="w-full max-w-[320px] rounded-2xl p-4 border-2 transition flex items-center gap-3.5 text-left ${
            echoClaimed
              ? 'bg-[#ECF5F1] border-[#B7D7CA] text-[#174939] cursor-default'
              : doneCount === 7
                ? 'bg-gradient-to-r from-[#C45733] to-[#D97742] border-[#A64526] text-white shadow-lg echo-node-active'
                : 'bg-[#FFFDF9] border-dashed border-[#D6CBB8] text-stone-600'
          }">
            <div class="w-14 h-14 rounded-2xl flex items-center justify-center text-2xl shrink-0 ${
              echoClaimed ? 'bg-[#1E5B47] text-white' : doneCount === 7 ? 'bg-white/20 text-white' : 'bg-[#F6F1E9]'
            }">${echoClaimed ? '✓' : doneCount === 7 ? '🎁' : '🔊'}</div>
            <div class="min-w-0 flex-1">
              <div class="font-serif font-bold text-sm">${echoClaimed ? '已領取本週回音獎勵' : doneCount === 7 ? '開啟本週回音獎勵！' : '週回音獎勵寶箱'}</div>
              <div class="text-xs mt-0.5 ${echoClaimed ? 'text-[#1E5B47]' : doneCount === 7 ? 'text-white/90' : 'text-stone-500'}">
                ${echoClaimed ? '本週 7 天聲波已完整收錄，繼續挑戰下一週吧！' : doneCount === 7 ? '點此領取 +60 經驗與 +30 點數加碼' : `還差 ${7 - doneCount} 天即可解鎖 +60 經驗與 +30 點數`}
              </div>
            </div>
          </button>
        </div>`;

      document.getElementById('sevenDayGrid').innerHTML = nodesHtml + echoChestHtml;
    }

    async claimWeeklyEcho() {
      try {
        const pace = this.getWeekEffectivePace(this.currentWeek, this.currentTrackId);
        const res = await this.apiFetch('/api/rewards/weekly-echo', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ track: this.currentTrackId, week: this.currentWeek, pace })
        });
        if (res.progress) this.progress = res.progress;
        this.renderTopMetrics();
        this.renderStudyDashboard();
        soundFx.playVictory();
        if (navigator.vibrate) navigator.vibrate([25, 45, 30]);
        this.showToast(res.message || '🎉 領取週回音獎勵成功！', 'success');
      } catch (err) {
        this.showToast(err.message || '完成本週 7 天聲波路徑即可領取回音獎勵！', 'info');
      }
    }

    async startWeeklyDay(dayNum, bypassBingeGuard = false) {
      const todayKey = this.progress?.today_date || new Date().toISOString().slice(0, 10);
      const todayUnits = Number(this.progress?.today_units || 0);
      let weekDone = 0;
      for (let d = 1; d <= 7; d++) if (this.isDayCompleted(d)) weekDone++;
      // 軟性記憶保護：同一天內已練完一整週（>= 7 單元）且正要開啟全新一週時，給一次溫馨提醒但保留衝刺選擇權
      if (!bypassBingeGuard && todayUnits >= 7 && weekDone === 0 && this._bingeAckDate !== todayKey) {
        this.showConfirm(
          '🧠 記憶教練溫馨提醒',
          '您今天已經完成一整週的進度了！一次吸收過多新字容易互相干擾，建議明天睡一覺再開啟新週次記憶效果最好。若您正在考前衝刺，也可以繼續挑戰下一週。',
          () => {
            this._bingeAckDate = todayKey;
            this.startWeeklyDay(dayNum, true);
          }
        );
        return;
      }
      soundFx.playPop();
      const weekWords = this.getWeekWords();
      if (weekWords.length === 0) return;
      const dayMeta = WEEKLY_DAYS[dayNum - 1];
      let adaptivePlan = null;
      try {
        adaptivePlan = await this.apiFetch(`/api/ml/adaptive-plan?track=${encodeURIComponent(this.currentTrackId)}&week=${this.currentWeek}&day=${dayNum}`);
      } catch (e) {}
      const fullQueue = this.buildDayQueue(dayNum, weekWords, adaptivePlan);
      // 20/30 字時自動切分為單節 <= 16 題（Part 1 / Part 2），控制單次約 15 分鐘內
      const maxPerPart = 16;
      const totalParts = fullQueue.length > maxPerPart ? Math.ceil(fullQueue.length / maxPerPart) : 1;
      const queue = totalParts > 1 ? fullQueue.slice(0, maxPerPart) : fullQueue;
      this.activeSession = {
        type: 'weekly_day', dayKey: this.getDayKey(dayNum),
        track: this.currentTrackId, week: this.currentWeek, day: dayNum,
        partNo: 1, totalParts,
        title: `Week ${this.currentWeek} · ${dayMeta.tag}：${dayMeta.title}${totalParts > 1 ? `（第 1/${totalParts} 節）` : ''}`
      };
      this.launchQuizQueue(queue, adaptivePlan?.diagnostic_reason || '');
    }

    async startAiSmartReview(limit = 12, countTowardToday = false) {
      soundFx.playPop();
      const safeLimit = Math.max(1, Math.min(30, Number(limit) || 12));
      const [data, adaptivePlan] = await Promise.all([
        this.apiFetch(`/api/ml/due-reviews?limit=${safeLimit}`),
        this.apiFetch(`/api/ml/adaptive-plan?track=${encodeURIComponent(this.currentTrackId)}&week=0&day=0`).catch(() => null),
      ]);
      const selected = data.selected || [];
      if (selected.length === 0) return;
      const overrides = adaptivePlan?.word_mode_overrides || {};
      const fallbackModes = ['blind_recall', 'listen_pick', 'sentence_cloze', 'dictation_spell', 'en_clue_pick'];
      const queue = selected.map((w, idx) => ({
        mode: overrides[w.id] || fallbackModes[idx % fallbackModes.length],
        wordObj: w,
        isMlScheduled: true
      }));
      const trackDialogues = this.shuffleArray(this.dialogues.filter(d => d.track === this.currentTrackId));
      if (trackDialogues.length > 0 && adaptivePlan?.weakest_skills?.includes('聽')) {
        const dlg = trackDialogues[0];
        const wordObj = selected.find(w => w.id === dlg.word_id) || selected[0];
        queue.push({ mode: 'listening_dialogue', dialogueObj: dlg, wordObj, isMlScheduled: true });
      }
      if (countTowardToday) {
        const recDay = this.getRecommendedDay();
        const alreadyDone = this.isDayCompleted(recDay);
        this.activeSession = {
          type: 'ml_review',
          dayKey: alreadyDone ? null : this.getDayKey(recDay),
          track: this.currentTrackId,
          week: alreadyDone ? 0 : this.currentWeek,
          day: alreadyDone ? 0 : recDay,
          partNo: 1,
          totalParts: 1,
          title: `記憶曲線急救複習 (${queue.length} 題 · 抵今日進度)`
        };
      } else {
        this.activeSession = { type: 'ml_review', dayKey: null, track: this.currentTrackId, week: 0, day: 0, title: `AI 遺忘曲線智慧抽考 (${queue.length} 題)` };
      }
      this.launchQuizQueue(this.shuffleArray(queue), adaptivePlan?.diagnostic_reason || '');
    }

    startWeekFlashcardPreview() {
      soundFx.playPop();
      const weekWords = this.getWeekWords();
      if (weekWords.length === 0) return;
      this.activeSession = { type: 'preview', dayKey: null, track: this.currentTrackId, week: this.currentWeek, day: 0, title: `Week ${this.currentWeek} · 20 字盲測` };
      this.launchQuizQueue(weekWords.map(w => ({ mode: 'blind_recall', wordObj: w })));
    }

    buildDayQueue(dayNum, weekWords, adaptivePlan = null) {
      const shuffled = this.shuffleArray(weekWords);
      const half = Math.ceil(shuffled.length / 2);
      const weekWordIds = new Set(weekWords.map(w => w.id));
      const weekDialogues = this.shuffleArray(this.dialogues.filter(d => d.track === this.currentTrackId && weekWordIds.has(d.word_id)));
      const otherTrackDialogues = this.shuffleArray(this.dialogues.filter(d => d.track === this.currentTrackId && !weekWordIds.has(d.word_id)));
      const wordById = Object.fromEntries(weekWords.map(w => [w.id, w]));
      const overrides = adaptivePlan?.word_mode_overrides || {};
      const bonusWords = (adaptivePlan?.bonus_words || []).filter(bw => !weekWords.some(ww => ww.id === bw.id));
      const pickBonusMode = (w, fallbackMode) => overrides[w.id] || fallbackMode;
      const queue = [];

      if (dayNum === 1) {
        shuffled.slice(0, half).forEach((w, i) => {
          const mode = (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'en_to_zh';
          queue.push({ mode, wordObj: w });
        });
        shuffled.slice(half).forEach((w, i) => {
          const mode = (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'zh_to_en';
          queue.push({ mode, wordObj: w });
        });
        if (shuffled.length >= 6) {
          queue.push({ mode: 'match_pairs', wordObj: shuffled[0], pairWords: shuffled.slice(0, 6) });
          queue.push({ mode: 'match_pairs', wordObj: shuffled[6] || shuffled[0], pairWords: shuffled.slice(6, 12).length >= 4 ? shuffled.slice(6, 12) : shuffled.slice(0, 6) });
        }
        return queue;
      }
      if (dayNum === 2) {
        shuffled.forEach((w, i) => {
          const baseMode = i < 5 ? 'listen_pick' : i < 9 ? 'listen_sentence_pick' : 'en_clue_pick';
          const mode = (i % 4 === 3 && overrides[w.id]) ? overrides[w.id] : baseMode;
          queue.push({ mode, wordObj: w });
        });
        const dialoguePool = weekDialogues.length > 0 ? weekDialogues.slice(0, 2) : otherTrackDialogues.slice(0, 1);
        dialoguePool.forEach(dlg => {
          queue.push({ mode: 'listening_dialogue', dialogueObj: dlg, wordObj: wordById[dlg.word_id] || shuffled[0] });
        });
        return this.shuffleArray(queue);
      }
      if (dayNum === 3) {
        shuffled.slice(0, half).forEach(w => queue.push({ mode: 'speak_word', wordObj: w }));
        shuffled.slice(half).forEach(w => queue.push({ mode: 'speak_sentence', wordObj: w }));
        return queue;
      }
      if (dayNum === 4) {
        shuffled.slice(0, half).forEach((w, i) => queue.push({ mode: (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'letter_scramble', wordObj: w }));
        shuffled.slice(half).forEach((w, i) => queue.push({ mode: (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'dictation_spell', wordObj: w }));
        return queue;
      }
      if (dayNum === 5) {
        shuffled.slice(0, half).forEach((w, i) => queue.push({ mode: (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'sentence_cloze', wordObj: w }));
        shuffled.slice(half).forEach((w, i) => queue.push({ mode: (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'sentence_builder', wordObj: w }));
        return queue;
      }
      if (dayNum === 6) {
        shuffled.slice(0, half).forEach((w, i) => queue.push({ mode: (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'blind_recall', wordObj: w }));
        shuffled.slice(half).forEach((w, i) => queue.push({ mode: (i % 3 === 2 && overrides[w.id]) ? overrides[w.id] : 'mini_write', wordObj: w }));
        return queue;
      }
      // Day 7 總複習：嚴格限縮於本週已學單字，不混入未學過的跨週新字
      const bossModes = ['listen_pick', 'speak_word', 'dictation_spell', 'sentence_cloze', 'en_clue_pick', 'speak_sentence', 'letter_scramble', 'sentence_builder', 'blind_recall', 'mini_write', 'zh_to_en', 'listen_sentence_pick'];
      shuffled.forEach((w, i) => queue.push({ mode: overrides[w.id] || bossModes[i % bossModes.length], wordObj: w }));
      if (weekDialogues.length > 0) {
        const dlg = weekDialogues[0];
        queue.push({ mode: 'listening_dialogue', dialogueObj: dlg, wordObj: wordById[dlg.word_id] || shuffled[0] });
      }
      return this.shuffleArray(queue);
    }

    launchQuizQueue(queue, adaptiveReason = '') {
      this.quizQueue = queue;
      this.currentSessionId = `ses_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.currentQuizIndex = 0;
      this.correctCountInSession = 0;
      this.retriedWordIds = new Set();
      const bannerEl = document.getElementById('quizAdaptiveBanner');
      if (bannerEl) {
        if (adaptiveReason) {
          bannerEl.innerText = `🧠 ${adaptiveReason}`;
          bannerEl.classList.remove('hidden');
        } else {
          bannerEl.classList.add('hidden');
        }
      }
      this.showScreen('quiz');
      this.startSessionTimer();
      this.loadQuestion();
    }

    startSessionTimer() {
      this.stopSessionTimer();
      this.sessionStartTime = Date.now();
      const tick = () => {
        const el = document.getElementById('quizTimerText');
        if (!el || !this.sessionStartTime) return;
        const sec = Math.floor((Date.now() - this.sessionStartTime) / 1000);
        el.innerText = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
      };
      tick();
      this.sessionTimerInterval = setInterval(tick, 1000);
    }
    stopSessionTimer() { if (this.sessionTimerInterval) { clearInterval(this.sessionTimerInterval); this.sessionTimerInterval = null; } }

    async loadQuestion() {
      speechEngine.stopAll();
      speechEngine.stopListening();
      this.selectedOptionIndex = null;
      this.isAnswerSubmitted = false;
      this.isRecording = false;
      this.lastSpeechConfidence = null;
      this.questionStartTime = Date.now();

      const task = this.quizQueue[this.currentQuizIndex];
      const w = task.wordObj;
      const mode = task.mode;

      document.getElementById('quizProgressBar').style.width = `${(this.currentQuizIndex / this.quizQueue.length) * 100}%`;
      document.getElementById('quizCurrentNum').innerText = this.currentQuizIndex + 1;
      document.getElementById('quizTotalNum').innerText = this.quizQueue.length;

      const modeLabels = {
        en_to_zh: '讀 · 英選中辨識', zh_to_en: '讀 · 中選英提取',
        listen_pick: '聽 · 純聽音辨義', listen_sentence_pick: '聽 · 語境聽力選詞',
        listening_dialogue: '🎧 模擬聽力測驗 · 對話理解',
        en_clue_pick: '讀 · 英英釋義推理', speak_word: '說 · 單字發音跟讀',
        speak_sentence: '說 · 原句口說朗讀', letter_scramble: '寫 · 音節方塊拼組',
        dictation_spell: '寫 · 聽音鍵盤拼寫', sentence_cloze: '讀 · 語境克漏填空',
        sentence_builder: '寫 · 語塊句型重組', blind_recall: '讀 · 無提示盲測回想',
        mini_write: '寫 · 無提示語境拼寫', match_pairs: '讀 · 六組詞義速配'
      };
      document.getElementById('quizBadgeType').innerText = modeLabels[mode] || '綜合訓練';
      document.getElementById('quizBadgeSource').innerText = w.examRef || '核心單字';
      const predPct = Math.round((w.predicted_recall || 0.5) * 100);
      document.getElementById('quizMlPredictBadge').innerText = task.isMlScheduled ? `AI 預測保留率 ${predPct}% (智慧複習)` : `AI 預測保留率 ${predPct}%`;
      this.updateWeakButtonUI(Boolean(w.is_weak));

      document.getElementById('bannerSuccess').classList.add('hidden');
      document.getElementById('bannerError').classList.add('hidden');
      document.getElementById('quizDefaultFooter').classList.remove('hidden');
      document.getElementById('btnCheckAnswer').disabled = true;
      setTimeout(() => document.getElementById('quizInstruction')?.focus({ preventScroll: true }), 20);

      if (mode === 'listening_dialogue') return this.renderListeningDialogueMode(task);
      if (mode === 'blind_recall') return this.renderBlindRecallMode(w);
      if (mode === 'match_pairs') return this.renderMatchPairsMode(task.pairWords);
      if (mode === 'speak_word' || mode === 'speak_sentence') return this.renderSpeakingMode(w, mode);
      if (mode === 'dictation_spell') return this.renderDictationSpellMode(w);
      if (mode === 'letter_scramble') return this.renderLetterScrambleMode(w);
      if (mode === 'sentence_builder') return this.renderSentenceBuilderMode(w);
      if (mode === 'mini_write') return this.renderMiniWriteMode(w);
      await this.renderMultipleChoiceMode(w, mode);
    }

    async fetchAdaptiveDistractors(w) {
      try {
        const data = await this.apiFetch(`/api/nlp/distractors?word_id=${encodeURIComponent(w.id)}`);
        if (data.distractors && data.distractors.length >= 3) return data.distractors;
      } catch (e) {}
      const trackWords = this.tracks[w.track]?.words || [];
      return this.shuffleArray(trackWords.filter(v => v.id !== w.id)).slice(0, 3);
    }

    async renderMultipleChoiceMode(w, mode) {
      const instr = document.getElementById('quizInstruction');
      const prompt = document.getElementById('quizPromptArea');
      const box = document.getElementById('quizOptionsContainer');
      box.innerHTML = '';

      const distractors = await this.fetchAdaptiveDistractors(w);
      const stratId = this.activeStrategy?.id || 'balanced';
      const stratStrategyLabels = {
        easy_distinct: '<span class="ml-2 text-[11px] font-semibold px-2 py-0.5 rounded bg-teal-50 text-teal-700 border border-teal-200">🟢 基礎辨識干擾項</span>',
        medium_adaptive: '<span class="ml-2 text-[11px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-600">🟡 漸進語意干擾項</span>',
        hard_semantic_trap: '<span class="ml-2 text-[11px] font-semibold px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">🔴 魔鬼高混淆陷阱</span>'
      };
      const nlpTag = distractors[0]?.selection_strategy ? (stratStrategyLabels[distractors[0].selection_strategy] || '') : '';

      let rawOptions = [];
      if (mode === 'en_to_zh') {
        instr.innerHTML = `請選出這個單字最精準的中文釋義：${nlpTag}`;
        prompt.innerHTML = `
          <div class="flex items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4">
            <div class="flex items-baseline gap-2.5 flex-wrap">
              <span class="text-2xl sm:text-3xl font-bold text-slate-900">${escapeHtml(w.word)}</span>
              <span class="text-sm font-mono text-slate-400">${escapeHtml(w.phonetic)}</span>
              <span class="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 text-xs font-semibold">${escapeHtml(w.pos)}</span>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <button onclick="app.speakWord('${escapeJs(w.word)}', this, false)" class="px-3 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700">🔊 發音</button>
              <button onclick="app.speakWord('${escapeJs(w.word)}', this, true)" class="px-2.5 py-2 rounded-lg bg-white border border-slate-200 text-slate-600 text-xs font-semibold">🐢 慢速</button>
            </div>
          </div>`;
        setTimeout(() => this.speakWord(w.word), 150);
        rawOptions = [{ display: w.zh, isCorrect: true }, ...distractors.map(d => ({ display: d.zh, isCorrect: false }))];
      } else if (mode === 'zh_to_en') {
        instr.innerHTML = `逆向提取：請選出符合下列中文意思的英文單字：${nlpTag}`;
        prompt.innerHTML = `<div class="bg-slate-50 border border-slate-200 rounded-xl p-4"><span class="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 text-xs font-semibold mr-2">${escapeHtml(w.pos)}</span><span class="text-xl font-bold text-slate-900">${escapeHtml(w.zh)}</span></div>`;
        rawOptions = [{ display: w.word, sub: w.phonetic, speakText: w.word, isCorrect: true }, ...distractors.map(d => ({ display: d.word, sub: d.phonetic, speakText: d.word, isCorrect: false }))];
      } else if (mode === 'listen_pick') {
        instr.innerHTML = `純聽音辨義：不顯示英文拼字，請聽發音選出中文意思：${nlpTag}`;
        prompt.innerHTML = `
          <div class="flex flex-col sm:flex-row items-center gap-4 bg-sky-50/70 border border-sky-200 rounded-xl p-5">
            <div class="flex items-center gap-2 shrink-0">
              <button onclick="app.speakWord('${escapeJs(w.word)}', this, false)" class="px-5 py-3 rounded-xl bg-indigo-600 text-white font-semibold text-sm">🔊 播放發音</button>
              <button onclick="app.speakWord('${escapeJs(w.word)}', this, true)" class="px-3.5 py-3 rounded-xl bg-white border border-slate-200 text-slate-700 font-semibold text-sm">🐢 慢速</button>
            </div>
            <div class="text-xs text-slate-600">詞性提示：<span class="font-bold text-slate-900">${escapeHtml(w.pos)}</span>（作答後揭曉拼字）</div>
          </div>`;
        setTimeout(() => this.speakWord(w.word), 150);
        rawOptions = [{ display: w.zh, isCorrect: true }, ...distractors.map(d => ({ display: d.zh, isCorrect: false }))];
      } else if (mode === 'listen_sentence_pick') {
        instr.innerHTML = `聽力語境：請聆聽整句英文，選出句子中出現的核心單字：${nlpTag}`;
        const hintBtnHtml = stratId === 'intensive'
          ? `<span class="text-[11px] font-semibold text-rose-600 bg-rose-50 px-2.5 py-1 rounded-lg border border-rose-200">🚀 魔鬼模式：已關閉中文提示</span>`
          : `<button onclick="document.getElementById('listenZhHint').classList.toggle('hidden')" class="px-3 py-2 rounded-lg text-xs font-semibold text-indigo-600">顯示/隱藏中文提示</button>`;
        prompt.innerHTML = `
          <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5">
            <div class="flex items-center gap-2 flex-wrap">
              <button onclick="app.speakWord('${escapeJs(w.sentence)}', this, false)" class="px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold">🔊 播放整句</button>
              <button onclick="app.speakWord('${escapeJs(w.sentence)}', this, true)" class="px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-700 text-xs font-semibold">🐢 慢速朗讀</button>
              ${hintBtnHtml}
            </div>
            <div id="listenZhHint" class="${stratId === 'conservative' ? '' : 'hidden'} text-xs text-slate-600 bg-white p-2.5 rounded-lg border border-slate-200">${escapeHtml(w.sentenceZh)}</div>
          </div>`;
        setTimeout(() => this.speakWord(w.sentence), 200);
        rawOptions = [{ display: w.word, sub: w.pos, isCorrect: true }, ...distractors.map(d => ({ display: d.word, sub: d.pos, isCorrect: false }))];
      } else if (mode === 'en_clue_pick') {
        instr.innerHTML = `英英釋義推理：請根據全英文解釋選出對應單字：${nlpTag}`;
        prompt.innerHTML = `
          <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-1.5">
            <div class="flex items-center justify-between text-xs text-slate-400 font-semibold">
              <span>English Definition (${escapeHtml(w.pos)})</span>
              <button onclick="app.speakWord('${escapeJs(w.enHint)}', this)" class="text-indigo-600 hover:underline">🔊 朗讀釋義</button>
            </div>
            <div class="text-base font-semibold text-slate-900">“${escapeHtml(w.enHint)}”</div>
          </div>`;
        rawOptions = [{ display: w.word, sub: w.phonetic, speakText: w.word, isCorrect: true }, ...distractors.map(d => ({ display: d.word, sub: d.phonetic, speakText: d.word, isCorrect: false }))];
      } else {
        instr.innerHTML = `語境克漏填空：請依上下文選出最適合的單字：${nlpTag}`;
        const target = w.blankWord || w.word;
        const regex = new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const cloze = escapeHtml(w.sentence).replace(regex, `<span class="inline-flex items-center px-2.5 py-0.5 mx-1 bg-[#ECF5F1] text-[#1E5B47] border border-dashed border-[#1E5B47]/60 rounded-lg font-bold text-sm align-baseline">[ 填入單字 · ${escapeHtml(w.pos)} ]</span>`);
        const clozeSpeech = w.sentence.replace(regex, 'blank');
        const clozeHintCtrl = stratId === 'intensive'
          ? `<div class="text-[11px] font-semibold text-rose-600">🚀 魔鬼模式：考場無中文翻譯提示</div>`
          : `<button onclick="document.getElementById('clozeZh').classList.toggle('hidden')" class="text-xs font-semibold text-slate-500 hover:text-indigo-600">顯示/隱藏中文翻譯</button>
             <div id="clozeZh" class="${stratId === 'conservative' ? '' : 'hidden'} text-xs text-slate-600 bg-slate-50 p-2.5 rounded-lg border border-slate-200">${escapeHtml(w.sentenceZh)}</div>`;
        prompt.innerHTML = `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between text-xs text-slate-400 font-semibold">
              <span>${escapeHtml(w.examRef)}</span>
              <button onclick="app.speakWord('${escapeJs(clozeSpeech)}', this)" class="text-indigo-600 hover:underline">🔊 朗讀題幹（空格念 blank）</button>
            </div>
            <div class="text-base sm:text-lg text-slate-900 font-medium leading-relaxed">${cloze}</div>
            ${clozeHintCtrl}
          </div>`;
        rawOptions = [{ display: w.blankWord || w.word, speakText: w.word, isCorrect: true }, ...distractors.map(d => ({ display: d.blankWord || d.word, speakText: d.word, isCorrect: false }))];
      }

      this.currentOptions = this.shuffleArray(rawOptions);
      this.currentOptions.forEach((opt, idx) => {
        const btn = document.createElement('button');
        btn.className = 'option-card w-full text-left p-3.5 rounded-xl border border-slate-200 bg-white font-medium text-slate-700 transition flex items-center justify-between hover:border-indigo-300 hover:bg-slate-50';
        const label = String.fromCharCode(65 + idx);
        btn.innerHTML = `
          <div class="flex items-center gap-3">
            <span class="w-7 h-7 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center text-xs font-bold text-slate-500 shrink-0">${label}</span>
            <div>
              <span class="text-sm sm:text-base text-slate-900 font-semibold">${escapeHtml(opt.display)}</span>
              ${opt.sub ? `<span class="text-xs font-mono text-slate-400 ml-2">${escapeHtml(opt.sub)}</span>` : ''}
            </div>
          </div>
          ${opt.speakText ? `<span onclick="event.stopPropagation(); app.speakWord('${escapeJs(opt.speakText)}', this)" class="text-slate-400 hover:text-indigo-600 p-1 text-sm">🔊</span>` : ''}`;
        btn.onclick = () => {
          if (opt.speakText) this.speakWord(opt.speakText);
          else soundFx.playPop();
          this.selectOption(idx);
        };
        box.appendChild(btn);
      });
    }

    selectOption(index) {
      if (this.isAnswerSubmitted) return;
      this.selectedOptionIndex = index;
      document.querySelectorAll('.option-card').forEach((card, idx) => {
        if (idx === index) {
          card.classList.remove('border-slate-200', 'bg-white');
          card.classList.add('border-indigo-600', 'bg-indigo-50/70', 'ring-2', 'ring-indigo-600/15');
        } else {
          card.classList.remove('border-indigo-600', 'bg-indigo-50/70', 'ring-2', 'ring-indigo-600/15');
          card.classList.add('border-slate-200', 'bg-white');
        }
      });
      document.getElementById('btnCheckAnswer').disabled = false;
    }

    // ==================== 模擬英文聽力測驗：雙人對話理解 (listening_dialogue) ====================
    playCurrentDialogue(slow = false) {
      const task = this.quizQueue[this.currentQuizIndex];
      const dlg = task?.dialogueObj;
      if (!dlg) return;
      const statusEl = document.getElementById('dialoguePlayingStatus');
      const accentEl = document.getElementById('dialogueAccentBadge');
      speechEngine.speakDialogue(dlg.turns, {
        slow,
        onAccent: (label) => {
          if (accentEl) accentEl.innerText = label;
        },
        onTurn: (idx, spk) => {
          if (statusEl) statusEl.innerText = `🔊 正在播放第 ${idx + 1}/${dlg.turns.length} 句（Speaker ${spk}）...`;
        },
        onDone: () => {
          if (statusEl) statusEl.innerText = '✓ 對話播放完畢，請選擇正確答案（可點擊上方重聽）';
        }
      });
    }

    renderListeningDialogueMode(task) {
      const dlg = task.dialogueObj;
      if (!dlg) {
        return this.renderMultipleChoiceMode(task.wordObj, 'listen_sentence_pick');
      }
      const instr = document.getElementById('quizInstruction');
      const prompt = document.getElementById('quizPromptArea');
      const box = document.getElementById('quizOptionsContainer');
      box.innerHTML = '';

      instr.innerHTML = `模擬英文聽力測驗（${escapeHtml(dlg.title)}）：請先聽完一段雙人對話，再選出正確答案：`;
      prompt.innerHTML = `
        <div class="bg-sky-50/70 border border-sky-200 rounded-xl p-4 space-y-3">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2">
              <button onclick="app.playCurrentDialogue(false)" class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold">🔊 播放對話</button>
              <button onclick="app.playCurrentDialogue(true)" class="px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-700 text-xs font-semibold">🐢 慢速播放</button>
              <span id="dialogueAccentBadge" class="px-2 py-1 rounded-md bg-white border border-sky-200 text-[11px] font-bold text-slate-700 whitespace-nowrap">多國口音</span>
            </div>
            <button onclick="document.getElementById('dialogueTranscriptBox').classList.toggle('hidden')" class="text-xs font-semibold text-indigo-600 hover:underline">顯示/隱藏逐字稿</button>
          </div>
          <div id="dialoguePlayingStatus" class="text-xs font-semibold text-sky-900">準備播放雙人英語對話...</div>
          <div id="dialogueTranscriptBox" class="hidden bg-white border border-sky-200 rounded-xl p-3 space-y-1.5 text-xs text-slate-700">
            ${dlg.turns.map(t => `<div><strong class="${t.speaker === 'A' ? 'text-indigo-700' : 'text-teal-700'}">Speaker ${escapeHtml(t.speaker)}:</strong> ${escapeHtml(t.text)}</div>`).join('')}
          </div>
          <div class="pt-2 border-t border-sky-200/70 text-sm sm:text-base font-bold text-slate-900">
            Q: ${escapeHtml(dlg.question)}
          </div>
        </div>`;

      setTimeout(() => this.playCurrentDialogue(false), 200);

      const indexed = dlg.options.map((opt, idx) => ({ display: opt, isCorrect: idx === dlg.answerIndex }));
      this.currentOptions = this.shuffleArray(indexed);
      this.currentOptions.forEach((opt, idx) => {
        const btn = document.createElement('button');
        btn.className = 'option-card w-full text-left p-3.5 rounded-xl border border-slate-200 bg-white font-medium text-slate-700 transition flex items-center gap-3 hover:border-indigo-300 hover:bg-slate-50';
        const label = String.fromCharCode(65 + idx);
        btn.innerHTML = `<span class="w-7 h-7 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center text-xs font-bold text-slate-500 shrink-0">${label}</span><span class="text-sm sm:text-base text-slate-900 font-semibold">${escapeHtml(opt.display)}</span>`;
        btn.onclick = () => { soundFx.playPop(); this.selectOption(idx); };
        box.appendChild(btn);
      });
    }

    setSpeakingEnginePref(pref) {
      this.speakingEnginePref = pref;
      const task = this.quizQueue[this.currentQuizIndex];
      if (task && (task.mode === 'speak_word' || task.mode === 'speak_sentence')) {
        this.renderSpeakingMode(task.wordObj, task.mode);
      }
    }

    renderSpeakingMode(w, mode) {
      const isSentence = mode === 'speak_sentence';
      this.speakingAttempts = 0;
      const targetText = isSentence ? w.sentence : w.word;
      const azureReady = speechEngine.isAzureReady();
      document.getElementById('quizDefaultFooter').classList.add('hidden');
      document.getElementById('quizInstruction').innerText = isSentence
        ? '請先聽示範發音，再按下麥克風朗讀整句英文（再按一次結束）：'
        : '請先聽示範發音，再按下麥克風唸出單字（也可唸出「I say + 單字」提高辨識率）：';

      const display = isSentence
        ? escapeHtml(w.sentence).replace(new RegExp((w.blankWord || w.word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), `<span class="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-900 font-bold">$&</span>`)
        : `<span class="text-2xl sm:text-3xl font-bold text-slate-900">${escapeHtml(w.word)}</span> <span class="text-sm font-mono text-slate-400 ml-2">${escapeHtml(w.phonetic)}</span>`;

      const engineSelectorHtml = azureReady
        ? `<span class="text-xs font-semibold px-2.5 py-1 rounded-md bg-sky-100 text-sky-800 border border-sky-200">☁️ Azure 四維發音評分已啟用</span>`
        : `<span class="text-xs font-semibold px-2.5 py-1 rounded-md bg-[#ECF5F1] text-[#1E5B47] border border-[#B7D7CA]">🎙️ 瀏覽器免費語音（含音素容錯）</span>`;

      document.getElementById('quizPromptArea').innerHTML = `
        <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2 flex-wrap">
              ${engineSelectorHtml}
              <button onclick="app.openWhisperLabModal()" class="text-[11px] font-semibold text-teal-700 hover:underline">
                🧪 測試麥克風與任何語言
              </button>
              <button onclick="app.openAzureModal()" class="text-[11px] font-semibold text-indigo-600 hover:underline">
                ${azureReady ? '調整 Azure 設定' : '選配 Azure 評分 →'}
              </button>
            </div>
            <div class="flex items-center gap-2">
              <button onclick="app.speakWord('${escapeJs(targetText)}', this, false)" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold">🔊 示範發音</button>
              <button onclick="app.speakWord('${escapeJs(targetText)}', this, true)" class="px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 text-xs font-semibold">🐢 慢速</button>
            </div>
          </div>
          <div class="text-base sm:text-lg font-medium text-slate-900 leading-relaxed">${display}</div>
          <div class="text-xs text-slate-500">中文：${escapeHtml(isSentence ? w.sentenceZh : w.zh)}</div>
        </div>`;
      setTimeout(() => this.speakWord(targetText), 180);

      document.getElementById('quizOptionsContainer').innerHTML = `
        <div class="bg-white border border-slate-200 rounded-2xl p-5 text-center space-y-3">
          <button id="btnMicRecord" onclick="app.toggleSpeakingRecord()" class="mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition">🎤</button>
          <div id="speakingStatusText" class="text-sm font-semibold text-slate-700">點擊麥克風開始口說評測</div>
          <div id="speakingTranscriptBox" class="hidden bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-left space-y-2"></div>
          <div class="pt-2 border-t border-slate-100">
            <button onclick="app.finishQuestionResult(true, app.quizQueue[app.currentQuizIndex].wordObj, '已完成靜音跟讀自評')" class="text-xs font-semibold text-slate-500 hover:text-indigo-600">不方便開麥克風？我已默唸跟讀 3 次（直接過關）</button>
          </div>
        </div>`;
    }

    toggleSpeakingRecord() {
      if (this.isAnswerSubmitted) return;
      const task = this.quizQueue[this.currentQuizIndex];
      const w = task.wordObj;
      const targetText = task.mode === 'speak_sentence' ? w.sentence : w.word;
      const btn = document.getElementById('btnMicRecord');
      const statusEl = document.getElementById('speakingStatusText');
      const boxEl = document.getElementById('speakingTranscriptBox');
      if (this.isRecording) {
        speechEngine.stopListening();
        this.isRecording = false;
        btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
        btn.innerText = '🎤';
        statusEl.innerText = '已停止錄音，點擊可重試';
        return;
      }

      this.isRecording = true;
      btn.className = 'mx-auto w-20 h-20 rounded-full bg-rose-600 animate-pulse text-white text-3xl flex items-center justify-center shadow-md transition';
      btn.innerText = '⏹️';
      statusEl.innerText = '正在聆聽中… 請唸出英文';
      boxEl.classList.add('hidden');

      const handlers = {
        onInterim: (interim) => {
          boxEl.classList.remove('hidden');
          boxEl.innerHTML = `<div class="text-xs text-slate-400">即時辨識中...</div><div class="text-sm font-semibold text-slate-800">“${escapeHtml(interim)}”</div>`;
        },
        onResult: (res) => {
          this.isRecording = false;
          btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
          btn.innerText = '🎤';
          const passed = res.score >= 60;
          if (res.engine === 'whisper' && typeof res.confidencePct === 'number') {
            this.lastSpeechConfidence = res.confidencePct;
          } else if (res.engine === 'azure' && typeof res.accuracyScore === 'number') {
            this.lastSpeechConfidence = res.accuracyScore;
          }

          boxEl.classList.remove('hidden');
          const whisperHtml = res.engine === 'whisper'
            ? `<div class="grid grid-cols-3 gap-2 pt-1 text-center text-xs"><div class="bg-white p-2 rounded border">詞彙命中 <strong>${res.textScore}%</strong></div><div class="bg-white p-2 rounded border">聲學信心 <strong>${res.confidencePct}%</strong></div><div class="bg-white p-2 rounded border">語音清晰度 <strong>${res.clarityPct}%</strong></div></div>`
            : '';
          const azureHtml = res.engine === 'azure'
            ? `<div class="grid grid-cols-3 gap-2 pt-1 text-center text-xs"><div class="bg-white p-2 rounded border">準確度 <strong>${res.accuracyScore}</strong></div><div class="bg-white p-2 rounded border">流暢度 <strong>${res.fluencyScore}</strong></div><div class="bg-white p-2 rounded border">完整度 <strong>${res.completenessScore}</strong></div></div>`
            : '';
          const wordsHtml = (res.matchedWords || []).map(item =>
            `<span class="inline-block px-1.5 py-0.5 mr-1 mb-1 rounded text-xs font-semibold ${item.ok ? 'bg-teal-100 text-teal-800' : 'bg-rose-100 text-rose-700'}">${escapeHtml(item.word)}</span>`
          ).join('');
          boxEl.innerHTML = `
            <div class="flex items-center justify-between text-xs font-bold">
              <span class="${passed ? 'text-teal-700' : 'text-amber-700'}">${passed ? '✓ 發音達標' : '再試一次或選擇略過'}</span>
              <span class="px-2 py-0.5 rounded bg-slate-200 text-slate-800">綜合分數：${res.score}</span>
            </div>
            <div class="text-xs text-slate-600">辨識結果：「${escapeHtml(res.transcript)}」</div>
            <div>${wordsHtml}</div>${whisperHtml}${azureHtml}`;
          if (passed) {
            statusEl.innerText = '口說檢測通過！';
            this.finishQuestionResult(true, w, `口說綜合得分 ${res.score} 分${res.confidencePct ? `（Whisper 聲學信心 ${res.confidencePct}%）` : ''}`);
          } else {
            this.speakingAttempts = (this.speakingAttempts || 0) + 1;
            if (this.speakingAttempts >= 3) {
              statusEl.innerText = '已連續練習 3 次，先讓您過關進入下一題！';
              this.finishQuestionResult(true, w, `已連續練習 3 次（最近得分 ${res.score} 分），先讓您過關繼續下一題`);
            } else {
              statusEl.innerText = `未達 60 分（第 ${this.speakingAttempts}/3 次），可再按一次麥克風重試（滿 3 次自動先過關）`;
            }
          }
        },
        onError: (msg) => {
          this.isRecording = false;
          btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
          btn.innerText = '🎤';
          statusEl.innerText = msg;
        }
      };

      speechEngine.startSpeakingEval(targetText, handlers);
    }

    renderDictationSpellMode(w) {
      const stratId = this.activeStrategy?.id || 'balanced';
      const target = w.word.trim();
      const chars = target.split('');
      const maskChars = chars.map((ch, idx) => {
        if (ch === ' ') return ' ';
        if (stratId === 'intensive') return '_';
        const isStart = idx === 0 || chars[idx - 1] === ' ';
        const isEnd = idx === chars.length - 1 || chars[idx + 1] === ' ';
        return (isStart || isEnd) ? ch : '_';
      });
      this._dictationTarget = target;
      this._dictationMaskChars = maskChars;
      this._dictationHintUsed = false;

      const formatMask = (arr) => arr.map(c => (c === ' ' ? '   ' : `${c} `)).join('').trim();
      const letterCount = target.replace(/\s+/g, '').length;
      const hasHidden = maskChars.includes('_');

      document.getElementById('quizInstruction').innerText = '聽音拼寫：請聽發音並搭配中文意思，拼出正確英文單字：';
      document.getElementById('quizPromptArea').innerHTML = `
        <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div><span class="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 text-xs font-semibold mr-2">${escapeHtml(w.pos)}</span><span class="text-xl font-bold text-slate-900">${escapeHtml(w.zh)}</span></div>
            <div class="flex items-center gap-2">
              <button onclick="app.speakWord('${escapeJs(w.word)}', this, false)" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold">🔊 播放</button>
              <button onclick="app.speakWord('${escapeJs(w.word)}', this, true)" class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 text-xs font-semibold">🐢 慢速</button>
            </div>
          </div>
          <div class="flex items-center justify-between text-xs text-slate-500">
            <span>拼字提示：<span id="dictationMaskText" class="font-mono font-bold text-indigo-700">${escapeHtml(formatMask(maskChars))}</span> (${target.length} 字元)</span>
            <span class="font-mono">${stratId === 'intensive' ? '魔鬼模式隱藏音標' : escapeHtml(w.phonetic)}</span>
          </div>
        </div>`;
      setTimeout(() => this.speakWord(w.word), 150);
      const cheatBtn = stratId === 'intensive'
        ? `<span class="text-[11px] font-semibold text-rose-600">🚀 進階挑戰：已關閉字母提示</span>`
        : (letterCount <= 3 || !hasHidden)
          ? `<span class="text-[11px] text-stone-400">短單字不提供額外字母提示</span>`
          : `<button id="btnRevealSpellHint" type="button" onclick="app.revealRandomSpellHint()" class="text-xs font-semibold text-[#1E5B47] hover:underline">💡 隨機提示一個字母</button>`;
      document.getElementById('quizOptionsContainer').innerHTML = `
        <div class="space-y-2">
          <input id="dictationInput" type="text" autocomplete="off" spellcheck="false"
            oninput="document.getElementById('btnCheckAnswer').disabled = !this.value.trim()"
            placeholder="輸入英文拼字後按 Enter..."
            class="w-full px-4 py-3.5 rounded-xl border border-slate-300 focus:border-indigo-600 focus:outline-none text-xl font-bold text-slate-900 bg-white">
          <div class="flex justify-end">${cheatBtn}</div>
        </div>`;
      setTimeout(() => document.getElementById('dictationInput')?.focus(), 100);
    }

    revealRandomSpellHint() {
      if (this._dictationHintUsed || !this._dictationTarget || !this._dictationMaskChars) return;
      const hiddenIndices = [];
      this._dictationMaskChars.forEach((ch, idx) => {
        if (ch === '_') hiddenIndices.push(idx);
      });
      if (hiddenIndices.length === 0) return;
      const pickIdx = hiddenIndices[Math.floor(Math.random() * hiddenIndices.length)];
      const revealedChar = this._dictationTarget[pickIdx];
      this._dictationMaskChars[pickIdx] = revealedChar;
      this._dictationHintUsed = true;

      const maskEl = document.getElementById('dictationMaskText');
      if (maskEl) {
        maskEl.innerText = this._dictationMaskChars.map(c => (c === ' ' ? '   ' : `${c} `)).join('').trim();
      }
      const btn = document.getElementById('btnRevealSpellHint');
      if (btn) {
        btn.disabled = true;
        btn.className = 'text-xs font-semibold text-stone-400 cursor-default';
        btn.innerText = `✓ 已提示第 ${pickIdx + 1} 格字母「${revealedChar}」`;
      }
      document.getElementById('dictationInput')?.focus();
    }

    renderLetterScrambleMode(w) {
      const clean = w.word.trim();
      const chunks = [];
      if (clean.length <= 7) { for (const c of clean) chunks.push(c); }
      else {
        let i = 0;
        while (i < clean.length) {
          const step = clean.length - i === 3 ? 3 : 2;
          chunks.push(clean.slice(i, i + step));
          i += step;
        }
      }
      this.scrambleChunks = this.shuffleArray(chunks.map((txt, idx) => ({ id: idx, txt })));
      this.scrambleSelectedIndices = [];
      document.getElementById('quizInstruction').innerText = '音節拼組：依序點擊下方字塊，拼出正確英文單字：';
      document.getElementById('quizPromptArea').innerHTML = `<div class="flex items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4"><div class="min-w-0"><span class="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 text-xs font-semibold mr-2">${escapeHtml(w.pos)}</span><span class="text-xl font-bold text-slate-900">${escapeHtml(w.zh)}</span></div><button type="button" onclick="app.speakWord('${escapeJs(w.word)}', this)" class="min-h-[40px] px-3.5 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold whitespace-nowrap shrink-0">🔊 發音</button></div>`;
      setTimeout(() => this.speakWord(w.word), 150);
      document.getElementById('quizOptionsContainer').innerHTML = `<div class="space-y-4"><div id="scrambleSlot" class="min-h-[60px] p-3 rounded-xl border border-dashed border-slate-300 bg-slate-50 flex items-center justify-center flex-wrap gap-2"></div><div id="scrambleBank" class="flex items-center justify-center flex-wrap gap-2"></div></div>`;
      this.renderScrambleUI();
    }

    renderScrambleUI() {
      const slot = document.getElementById('scrambleSlot');
      const bank = document.getElementById('scrambleBank');
      slot.innerHTML = this.scrambleSelectedIndices.length === 0
        ? `<span class="text-xs text-slate-400">點擊下方字塊組合單字...</span>`
        : this.scrambleSelectedIndices.map((bi, pos) =>
            `<button onclick="if(!app.isAnswerSubmitted){app.scrambleSelectedIndices.splice(${pos},1); app.renderScrambleUI();}" class="px-3.5 py-2 rounded-lg bg-indigo-600 text-white font-bold text-base">${escapeHtml(this.scrambleChunks[bi].txt)}</button>`
          ).join('');
      bank.innerHTML = this.scrambleChunks.map((item, idx) => {
        const used = this.scrambleSelectedIndices.includes(idx);
        return `<button onclick="if(!app.isAnswerSubmitted && !app.scrambleSelectedIndices.includes(${idx})){soundFx.playPop(); app.scrambleSelectedIndices.push(${idx}); app.renderScrambleUI();}" ${used ? 'disabled' : ''} class="px-3.5 py-2 rounded-lg border font-bold text-base ${used ? 'bg-slate-100 border-slate-200 text-transparent' : 'bg-white border-slate-300 text-slate-800 hover:border-indigo-500'}">${escapeHtml(item.txt)}</button>`;
      }).join('');
      document.getElementById('btnCheckAnswer').disabled = this.scrambleSelectedIndices.length !== this.scrambleChunks.length;
    }

    renderSentenceBuilderMode(w) {
      const rawWords = w.sentence.trim().split(/\s+/);
      const chunks = [];
      const targetLower = (w.blankWord || w.word).toLowerCase().split(' ')[0];
      let buf = [];
      rawWords.forEach(tok => {
        const clean = tok.toLowerCase().replace(/[^a-z-]/g, '');
        if (clean === targetLower || buf.length >= 3) {
          if (buf.length > 0) { chunks.push(buf.join(' ')); buf = []; }
          if (clean === targetLower) { chunks.push(tok); return; }
        }
        buf.push(tok);
      });
      if (buf.length > 0) chunks.push(buf.join(' '));
      this.builderExpected = chunks.join(' ');
      this.builderTokens = this.shuffleArray(chunks.map((txt, idx) => ({ id: idx, txt })));
      this.builderSelectedIndices = [];

      document.getElementById('quizInstruction').innerText = '句型重組：請依中文意思，依序點擊英文語塊拼出完整句子：';
      document.getElementById('quizPromptArea').innerHTML = `<div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2"><div class="flex items-center justify-between text-xs"><span class="font-semibold text-indigo-700">核心目標字：${escapeHtml(w.word)} (${escapeHtml(w.pos)})</span><button onclick="app.speakWord('${escapeJs(w.word)}', this)" class="text-indigo-600 font-semibold hover:underline">🔊 唸目標字</button></div><div class="text-base font-bold text-slate-900">${escapeHtml(w.sentenceZh)}</div></div>`;
      document.getElementById('quizOptionsContainer').innerHTML = `<div class="space-y-4"><div id="builderSlot" class="min-h-[68px] p-3.5 rounded-xl border border-dashed border-slate-300 bg-slate-50 flex items-center flex-wrap gap-2"></div><div id="builderBank" class="flex items-center flex-wrap gap-2"></div></div>`;
      this.renderBuilderUI();
    }

    renderBuilderUI() {
      const slot = document.getElementById('builderSlot');
      const bank = document.getElementById('builderBank');
      slot.innerHTML = this.builderSelectedIndices.length === 0
        ? `<span class="text-xs text-slate-400">依序點擊語塊組成句子...</span>`
        : this.builderSelectedIndices.map((bi, pos) =>
            `<button onclick="if(!app.isAnswerSubmitted){app.builderSelectedIndices.splice(${pos},1); app.renderBuilderUI();}" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-medium text-sm">${escapeHtml(this.builderTokens[bi].txt)}</button>`
          ).join('');
      bank.innerHTML = this.builderTokens.map((item, idx) => {
        const used = this.builderSelectedIndices.includes(idx);
        return `<button onclick="if(!app.isAnswerSubmitted && !app.builderSelectedIndices.includes(${idx})){soundFx.playPop(); app.builderSelectedIndices.push(${idx}); app.renderBuilderUI();}" ${used ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg border font-medium text-sm ${used ? 'bg-slate-100 border-slate-200 text-transparent' : 'bg-white border-slate-300 text-slate-800 hover:border-indigo-500'}">${escapeHtml(item.txt)}</button>`;
      }).join('');
      document.getElementById('btnCheckAnswer').disabled = this.builderSelectedIndices.length !== this.builderTokens.length;
    }

    renderMiniWriteMode(w) {
      const target = (w.blankWord || w.word).trim();
      const regex = new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const clozeHtml = escapeHtml(w.sentence).replace(
        regex,
        `<span class="inline-flex items-center px-2.5 py-0.5 mx-1 bg-[#FDF2EE] text-[#A64526] border border-dashed border-[#C45733]/70 rounded-lg font-bold text-sm align-baseline">[ 拼出單字 · ${escapeHtml(w.pos)} ]</span>`
      );
      const clozeSpeech = w.sentence.replace(regex, 'blank');
      document.getElementById('quizInstruction').innerText = '無提示語境詞形拼寫：請依中文語意與前後文，完全不看提示拼出正確單字（須留意時態與單複數變化）：';
      document.getElementById('quizPromptArea').innerHTML = `
        <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5">
          <div class="flex items-center justify-between text-xs text-slate-500 font-semibold">
            <span>${escapeHtml(w.examRef)} · <span class="text-indigo-700">${escapeHtml(w.zh)}</span></span>
            <button onclick="app.speakWord('${escapeJs(clozeSpeech)}', this)" class="text-indigo-600 hover:underline">🔊 朗讀題幹（空格念 blank）</button>
          </div>
          <div class="text-base sm:text-lg font-medium text-slate-900 leading-relaxed">${clozeHtml}</div>
          <div class="text-xs text-slate-600 bg-white p-2.5 rounded-lg border border-slate-200">中文語意：${escapeHtml(w.sentenceZh)}</div>
        </div>`;
      document.getElementById('quizOptionsContainer').innerHTML = `
        <div class="space-y-2">
          <input id="miniWriteInput" type="text" autocomplete="off" spellcheck="false"
            oninput="document.getElementById('btnCheckAnswer').disabled = this.value.trim().length < 2"
            onkeydown="if(event.key==='Enter' && !document.getElementById('btnCheckAnswer').disabled) app.checkCurrentAnswer();"
            placeholder="輸入單字（留意時態／詞形）"
            class="w-full p-3.5 rounded-xl border border-slate-300 focus:border-indigo-600 focus:outline-none text-base font-mono text-slate-900 bg-white">
        </div>`;
      setTimeout(() => document.getElementById('miniWriteInput')?.focus(), 100);
    }

    renderBlindRecallMode(w) {
      const stratId = this.activeStrategy?.id || 'balanced';
      document.getElementById('quizDefaultFooter').classList.add('hidden');
      document.getElementById('quizInstruction').innerText = '無提示主動回想：先在腦中回憶中文意思，再翻牌檢核：';
      const target = w.blankWord || w.word;
      const highlighted = escapeHtml(w.sentence).replace(new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), `<span class="px-1.5 py-0.5 bg-amber-100 text-slate-900 rounded font-bold underline">$&</span>`);
      const clueHtml = stratId === 'intensive'
        ? `<div class="text-[11px] font-semibold text-rose-600">🚀 魔鬼模式：已關閉英英線索</div>`
        : `<button id="btnBlindHint" onclick="this.classList.add('hidden'); document.getElementById('blindHintBox').classList.remove('hidden');" class="text-xs font-semibold text-indigo-600 hover:underline">顯示英英線索 (English Clue)</button>
           <div id="blindHintBox" class="${stratId === 'conservative' ? '' : 'hidden'} mt-1.5 bg-indigo-50/60 border border-indigo-200 rounded-xl p-3 text-xs font-semibold text-indigo-950">“${escapeHtml(w.enHint)}”</div>`;
      document.getElementById('quizPromptArea').innerHTML = `
        <div class="space-y-3">
          <div class="flex items-center justify-between bg-slate-900 text-white rounded-xl p-5">
            <div><span class="text-2xl sm:text-3xl font-bold text-white">${escapeHtml(w.word)}</span><span class="text-xs font-mono text-slate-300 ml-2">${escapeHtml(w.phonetic)}</span><span class="ml-2 px-2 py-0.5 rounded bg-white/15 text-xs">${escapeHtml(w.pos)}</span></div>
            <button onclick="app.speakWord('${escapeJs(w.word)}', this)" class="px-3.5 py-2 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold shrink-0">🔊 發音</button>
          </div>
          <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 text-sm text-slate-800 leading-relaxed">${highlighted}</div>
          <div>${clueHtml}</div>
        </div>`;
      setTimeout(() => this.speakWord(w.word), 150);
      document.getElementById('quizOptionsContainer').innerHTML = `
        <div id="blindFlipBtn"><button onclick="soundFx.playPop(); document.getElementById('blindFlipBtn').classList.add('hidden'); document.getElementById('blindRevealBox').classList.remove('hidden');" class="w-full py-3.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-semibold text-sm">翻開檢核中文釋義</button></div>
        <div id="blindRevealBox" class="hidden space-y-3">
          <div class="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2"><div class="text-xl font-bold text-slate-900">${escapeHtml(w.zh)}</div><div class="text-xs text-slate-600">${escapeHtml(w.sentenceZh)}</div><div class="text-xs text-indigo-900 bg-indigo-50 p-2.5 rounded-lg">💡 ${escapeHtml(w.examNote)}</div></div>
          <div class="grid grid-cols-2 gap-3">
            <button onclick="app.rateBlindRecall(false)" class="py-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold text-sm">沒想起來（下調穩定度）</button>
            <button onclick="app.rateBlindRecall(true)" class="py-3 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-semibold text-sm">秒懂記得（延長複習間隔）</button>
          </div>
        </div>`;
    }

    async rateBlindRecall(remembered) {
      if (this.isAnswerSubmitted) return;
      this.isAnswerSubmitted = true;
      const w = this.quizQueue[this.currentQuizIndex].wordObj;
      await this.submitReviewToML(w, 'blind_recall', remembered);
      if (remembered) { soundFx.playCorrect(); this.correctCountInSession++; }
      else { soundFx.playWrong(); this.enqueueRetryIfNeeded(w, 'en_to_zh'); }
      this.nextQuizQuestion();
    }

    renderMatchPairsMode(pairWords) {
      this.matchSelectedLeft = null; this.matchSelectedRight = null;
      this.matchedPairsCount = 0; this.totalPairsToMatch = pairWords.length;
      document.getElementById('quizInstruction').innerText = '詞義速配：先點左邊英文，再點右邊對應中文完成配對：';
      document.getElementById('quizPromptArea').innerHTML = `<div class="flex justify-between text-xs font-semibold text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5"><span>將 ${pairWords.length} 組單字配對完成</span><span id="matchProgressText">0 / ${pairWords.length}</span></div>`;
      const leftPool = this.shuffleArray(pairWords);
      const rightPool = this.shuffleArray(pairWords);
      document.getElementById('quizOptionsContainer').innerHTML = `<div class="grid grid-cols-2 gap-3"><div id="matchColLeft" class="space-y-2"></div><div id="matchColRight" class="space-y-2"></div></div>`;
      leftPool.forEach(w => {
        const b = document.createElement('button');
        b.className = 'match-card w-full p-3 rounded-xl border border-slate-200 bg-white font-semibold text-slate-900 text-sm flex justify-between hover:border-indigo-400';
        b.innerHTML = `<span>${escapeHtml(w.word)}</span><span class="text-xs text-slate-400">${escapeHtml(w.pos)}</span>`;
        b.onclick = () => this.handleMatchClick('left', w.id, b, w.word);
        document.getElementById('matchColLeft').appendChild(b);
      });
      rightPool.forEach(w => {
        const b = document.createElement('button');
        b.className = 'match-card w-full p-3 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs sm:text-sm text-left truncate hover:border-indigo-400';
        b.innerText = w.zh;
        b.onclick = () => this.handleMatchClick('right', w.id, b, null);
        document.getElementById('matchColRight').appendChild(b);
      });
    }

    handleMatchClick(side, wordId, btnEl, speakText) {
      if (this.isAnswerSubmitted) return;
      if (speakText) this.speakWord(speakText); else soundFx.playPop();
      if (side === 'left') {
        document.querySelectorAll('#matchColLeft .match-card').forEach(e => e.classList.remove('selected'));
        this.matchSelectedLeft = { id: wordId, el: btnEl }; btnEl.classList.add('selected');
      } else {
        document.querySelectorAll('#matchColRight .match-card').forEach(e => e.classList.remove('selected'));
        this.matchSelectedRight = { id: wordId, el: btnEl }; btnEl.classList.add('selected');
      }
      if (this.matchSelectedLeft && this.matchSelectedRight) {
        const l = this.matchSelectedLeft, r = this.matchSelectedRight;
        this.matchSelectedLeft = null; this.matchSelectedRight = null;
        if (l.id === r.id) {
          soundFx.playCorrect();
          l.el.classList.remove('selected'); r.el.classList.remove('selected');
          l.el.classList.add('matched'); r.el.classList.add('matched');
          this.matchedPairsCount++;
          document.getElementById('matchProgressText').innerText = `${this.matchedPairsCount} / ${this.totalPairsToMatch}`;
          if (this.matchedPairsCount >= this.totalPairsToMatch) this.finishQuestionResult(true, this.quizQueue[this.currentQuizIndex].wordObj, '全部配對完成！');
        } else {
          soundFx.playWrong();
          l.el.classList.add('anim-shake', 'border-rose-400'); r.el.classList.add('anim-shake', 'border-rose-400');
          setTimeout(() => { l.el.classList.remove('selected', 'anim-shake', 'border-rose-400'); r.el.classList.remove('selected', 'anim-shake', 'border-rose-400'); }, 360);
        }
      }
    }

    async submitReviewToML(w, mode, isCorrect) {
      const responseMs = Math.max(300, Date.now() - (this.questionStartTime || Date.now()));
      try {
        return await this.apiFetch('/api/review', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            word_id: w.id,
            skill: MODE_SKILL_MAP[mode] || '讀',
            mode,
            is_correct: Boolean(isCorrect),
            response_ms: responseMs,
            speech_confidence: this.lastSpeechConfidence,
            session_id: this.currentSessionId || null
          })
        });
      } catch (e) { return null; }
    }

    checkCurrentAnswer() {
      if (this.isAnswerSubmitted) return;
      const task = this.quizQueue[this.currentQuizIndex];
      const w = task.wordObj;
      const mode = task.mode;
      let isRight = false, msg = null;

      if (mode === 'dictation_spell') {
        const val = (document.getElementById('dictationInput')?.value || '').trim().toLowerCase();
        isRight = val === w.word.trim().toLowerCase() || val === (w.blankWord || w.word).trim().toLowerCase();
        if (!isRight) msg = `輸入為「${val}」，正確拼法：`;
      } else if (mode === 'letter_scramble') {
        const built = this.scrambleSelectedIndices.map(i => this.scrambleChunks[i].txt).join('');
        isRight = built.toLowerCase() === w.word.trim().toLowerCase();
        if (!isRight) msg = `組成「${built}」，正確拼法：`;
      } else if (mode === 'sentence_builder') {
        const built = this.builderSelectedIndices.map(i => this.builderTokens[i].txt).join(' ');
        isRight = built.toLowerCase() === this.builderExpected.toLowerCase();
        if (!isRight) msg = '語序略有不同，參考原句：';
      } else if (mode === 'mini_write') {
        const val = (document.getElementById('miniWriteInput')?.value || '').trim();
        const valLower = val.toLowerCase();
        const expected = (w.blankWord || w.word).trim();
        const expectedLower = expected.toLowerCase();
        const baseLower = w.word.trim().toLowerCase();
        isRight = valLower === expectedLower;
        if (isRight) {
          msg = `完全命中「${expected}」！語意與詞形變化皆正確。`;
        } else if (expectedLower !== baseLower && valLower === baseLower) {
          msg = `詞根「${val}」正確，但此句需注意時態／單複數詞形變化，正解為「${expected}」：`;
        } else {
          msg = `輸入為「${val}」，此語境正確拼法應為「${expected}」：`;
        }
      } else {
        if (this.selectedOptionIndex === null) return;
        isRight = Boolean(this.currentOptions[this.selectedOptionIndex]?.isCorrect);
      }
      this.finishQuestionResult(isRight, w, msg);
    }

    skipOrShowAnswer() {
      if (this.isAnswerSubmitted) return;
      const task = this.quizQueue[this.currentQuizIndex];
      if (task.mode === 'match_pairs') return this.finishQuestionResult(true, task.wordObj, '已略過配對');
      this.finishQuestionResult(false, task.wordObj, '已記錄至 AI 模型，稍後將安排重練：');
    }

    enqueueRetryIfNeeded(w, mode, dialogueObj = null) {
      if (!this.retriedWordIds.has(w.id)) {
        this.retriedWordIds.add(w.id);
        const retryMode = mode === 'match_pairs'
          ? 'en_to_zh'
          : (mode === 'listening_dialogue' && !dialogueObj ? 'listen_sentence_pick' : mode);
        const retryTask = { mode: retryMode, wordObj: w, isRetry: true };
        if (retryMode === 'listening_dialogue' && dialogueObj) {
          retryTask.dialogueObj = dialogueObj;
        }
        this.quizQueue.push(retryTask);
        const totalEl = document.getElementById('quizTotalNum');
        if (totalEl) totalEl.innerText = this.quizQueue.length;
        this.showToast('已於本單元尾端加入 1 題補練（總題數 +1）', 'info');
      }
    }

    highlightChoiceOptions() {
      const cards = document.querySelectorAll('.option-card');
      if (!cards.length || !this.currentOptions?.length) return;
      cards.forEach((card, idx) => {
        const opt = this.currentOptions[idx];
        card.disabled = true;
        card.classList.remove('border-indigo-600', 'bg-indigo-50/70', 'ring-2', 'ring-indigo-600/15', 'hover:border-indigo-300', 'hover:bg-slate-50');
        if (opt?.isCorrect) {
          card.classList.add('border-teal-500', 'bg-teal-50', 'ring-2', 'ring-teal-500/20');
        } else if (idx === this.selectedOptionIndex) {
          card.classList.add('border-rose-500', 'bg-rose-50', 'ring-2', 'ring-rose-500/20');
        }
      });
    }

    async finishQuestionResult(isRight, w, customMsg = null) {
      this.isAnswerSubmitted = true;
      this.highlightChoiceOptions();
      const task = this.quizQueue[this.currentQuizIndex];
      const mlRes = await this.submitReviewToML(w, task.mode, isRight);

      if (isRight) this.correctCountInSession++;
      else this.enqueueRetryIfNeeded(w, task.mode, task.dialogueObj || null);

      document.getElementById('quizDefaultFooter').classList.add('hidden');
      this.speakWord(w.word);

      const mlNote = mlRes
        ? `<span class="inline-block mt-1 px-2 py-0.5 rounded bg-white/80 border border-slate-200 text-[11px] font-semibold text-slate-700">🧠 AI 記憶穩定度：${mlRes.stability_before} 天 → <strong>${mlRes.stability_after} 天</strong>（模型已更新，累計 ${mlRes.real_samples} 筆特徵）</span>`
        : '';

      let deepHtml = `<div class="space-y-1"><div class="flex justify-between text-xs font-semibold text-slate-700"><span>考題原句 (${escapeHtml(w.examRef)})</span><button onclick="app.speakWord('${escapeJs(w.sentence)}', this)" class="text-indigo-600">🔊 朗讀</button></div><div class="text-xs sm:text-sm font-medium text-slate-900">“${escapeHtml(w.sentence)}”</div><div class="text-xs text-slate-500">${escapeHtml(w.sentenceZh)}</div></div>`;
      if (task.mode === 'listening_dialogue' && task.dialogueObj) {
        const dlg = task.dialogueObj;
        deepHtml = `
          <div class="space-y-1.5 text-xs">
            <div class="font-bold text-slate-800">🎧 對話解析：${escapeHtml(dlg.explanation)}</div>
            <div class="space-y-1 pt-1 border-t border-slate-100 text-slate-600">
              ${dlg.turns.map(t => `<div><strong class="${t.speaker === 'A' ? 'text-indigo-700' : 'text-teal-700'}">Speaker ${escapeHtml(t.speaker)}:</strong> ${escapeHtml(t.text)}</div>`).join('')}
            </div>
          </div>`;
      }

      if (isRight) {
        if (navigator.vibrate) navigator.vibrate(15);
        soundFx.playCorrect();
        document.getElementById('successDetail').innerHTML = `${customMsg ? `<div class="text-xs font-semibold text-teal-700">${escapeHtml(customMsg)}</div>` : ''}<strong>${escapeHtml(w.word)}</strong> <span class="font-mono text-xs">${escapeHtml(w.phonetic)}</span> (${escapeHtml(w.pos)}) — ${escapeHtml(w.zh)}<div>${mlNote}</div>`;
        document.getElementById('successEtymologyBox').innerHTML = `💡 ${escapeHtml(w.examNote)}`;
        document.getElementById('successSentenceDeepDive').innerHTML = deepHtml;
        const nextBtn = document.querySelector('#bannerSuccess button[onclick*="nextQuizQuestion"]');
        if (nextBtn) nextBtn.innerText = this.currentQuizIndex >= this.quizQueue.length - 1 ? '完成本單元 🎉' : '下一題 →';
        const banner = document.getElementById('bannerSuccess');
        banner.classList.remove('hidden');
        banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        soundFx.playWrong();
        document.getElementById('errorCorrectAnswer').innerHTML = `${customMsg ? `<div class="text-xs text-rose-700">${escapeHtml(customMsg)}</div>` : ''}<strong>${escapeHtml(w.word)}</strong> <span class="font-mono text-xs">${escapeHtml(w.phonetic)}</span> (${escapeHtml(w.pos)}) — ${escapeHtml(w.zh)}<div>${mlNote}</div>`;
        document.getElementById('errorExplanationBox').innerHTML = `⚠️ ${escapeHtml(w.examNote)}`;
        document.getElementById('errorSentenceDeepDive').innerHTML = deepHtml;
        const nextBtn = document.querySelector('#bannerError button[onclick*="nextQuizQuestion"]');
        if (nextBtn) nextBtn.innerText = this.currentQuizIndex >= this.quizQueue.length - 1 ? '完成本單元 🎉' : '繼續 →';
        const banner = document.getElementById('bannerError');
        banner.classList.remove('hidden');
        banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }

    nextQuizQuestion() {
      this.currentQuizIndex++;
      if (this.currentQuizIndex < this.quizQueue.length) this.loadQuestion();
      else this.finishQuizSession();
    }

    async finishQuizSession() {
      this.stopSessionTimer();
      soundFx.playVictory();
      const total = this.quizQueue.length;
      const accuracy = Math.min(100, Math.round((this.correctCountInSession / Math.max(1, total)) * 100));
      const xp = this.correctCountInSession * 10 + 30;
      const sec = this.sessionStartTime ? Math.floor((Date.now() - this.sessionStartTime) / 1000) : 0;

      const prevLevel = this.progress?.rewards?.level || 1;
      let awardedXp = xp;
      let lastSettleRes = null;
      try {
        const settleRes = await this.apiFetch('/api/complete-unit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: this.currentSessionId || null,
            day_key: this.activeSession?.dayKey || null,
            track: this.activeSession?.track || this.currentTrackId,
            week: this.activeSession?.week || this.currentWeek,
            day: this.activeSession?.day || 0,
            pace: this.me?.weekly_pace || 10,
            part_no: this.activeSession?.partNo || 1,
            total_parts: this.activeSession?.totalParts || 1,
            accuracy, xp, duration_sec: sec
          })
        });
        lastSettleRes = settleRes;
        if (typeof settleRes?.xp_awarded === 'number') awardedXp = settleRes.xp_awarded;
        if (settleRes?.points_gained > 0) this._lastPointsGained = settleRes.points_gained;
        else this._lastPointsGained = 0;
        if (navigator.vibrate) navigator.vibrate([20, 40, 25]);
        await this.fetchBootstrap();
        if (lastSettleRes?.week_completed) {
          const nextW = Math.min(this.getTotalWeeks(), (this.activeSession?.week || this.currentWeek) + 1);
          this.currentWeek = nextW;
          const promoMsg = lastSettleRes.gold_week_quota_used
            ? `🎉 本週 7 天全通關！本次金會員的 1 週加速體驗已完成，第 ${nextW} 週將自動回到免費每週 10 字（升級白金可不限週次衝刺）。`
            : lastSettleRes.pace_promoted_to
              ? `🎉 本週 7 天全通關！已自動進入第 ${nextW} 週，並套用您預約的每週 ${lastSettleRes.pace_promoted_to} 字方案！`
              : `🎉 本週 7 天全通關！已自動為您開啟第 ${nextW} 週鍛鍊！`;
          this.showToast(promoMsg, 'success');
        }
      } catch (e) {}

      const pacingEl = document.getElementById('victoryPacingNote');
      if (pacingEl) {
        if (lastSettleRes?.pacing_note) {
          if (lastSettleRes.rest_reminder) {
            pacingEl.className = 'max-w-md w-full px-4 py-3 rounded-2xl bg-[#FDF2EE] border border-[#F2C7B7] text-[#A64526] text-xs font-medium leading-relaxed text-left';
            pacingEl.innerText = `🌙 ${lastSettleRes.pacing_note}`;
          } else if (lastSettleRes.reward_tier === 'momentum_bonus') {
            pacingEl.className = 'max-w-md w-full px-4 py-3 rounded-2xl bg-[#ECF5F1] border border-[#B7D7CA] text-[#174939] text-xs font-semibold leading-relaxed text-left';
            pacingEl.innerText = `🔥 ${lastSettleRes.pacing_note}`;
          } else {
            pacingEl.className = 'max-w-md w-full px-4 py-3 rounded-2xl bg-[#F6F1E9] border border-[#E5DCCD] text-stone-700 text-xs font-medium leading-relaxed text-left';
            pacingEl.innerText = `✨ ${lastSettleRes.pacing_note}`;
          }
          pacingEl.classList.remove('hidden');
        } else {
          pacingEl.classList.add('hidden');
        }
      }

      const newRewards = this.progress?.rewards || { level: 1, next_level_xp: 150, available_passes: 0 };
      const lvlBanner = document.getElementById('victoryLevelUpBanner');
      if (lvlBanner) {
        if (newRewards.level > prevLevel) {
          const gained = newRewards.level - prevLevel;
          const ptsText = this._lastPointsGained ? `＋ 獎勵點數 +${this._lastPointsGained} 點` : '';
          lvlBanner.innerText = `🎉 恭喜升至 Lv.${newRewards.level}！獲得 ${gained} 張「休息一天」券 ${ptsText}（下次升級需 ${newRewards.next_level_xp} XP）`;
          lvlBanner.classList.remove('hidden');
        } else {
          lvlBanner.classList.add('hidden');
        }
      }

      document.getElementById('victorySubtitle').innerText = this.activeSession?.title || '單元完成';
      document.getElementById('victoryXp').innerText = `+${awardedXp} XP`;
      document.getElementById('victoryAccuracy').innerText = `${accuracy}%`;
      document.getElementById('victoryDuration').innerText = `${Math.floor(sec / 60)}分${sec % 60}秒`;
      document.getElementById('victoryStreakMsg').innerText = `連續學習第 ${this.progress.streak} 天 · 今日完成 ${this.progress.today_units} 單元`;
      this.showScreen('victory');
    }

    async toggleCurrentWordWeak() {
      const task = this.quizQueue[this.currentQuizIndex];
      if (!task?.wordObj) return;
      const data = await this.apiFetch('/api/word/toggle-weak', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ word_id: task.wordObj.id })
      });
      task.wordObj.is_weak = data.is_weak;
      this.updateWeakButtonUI(data.is_weak);
    }

    updateWeakButtonUI(isWeak) {
      const btn = document.getElementById('btnToggleWeakStar');
      if (!btn) return;
      btn.innerText = isWeak ? '★ 已列重點複習' : '☆ 標記不熟';
      btn.className = isWeak
        ? 'text-xs font-semibold px-3 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-700'
        : 'text-xs font-semibold px-3 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 hover:bg-slate-50';
    }

    // ==================== 白話文 AI 學習診斷 ＋ 技術設計頁資料渲染 ====================
    async loadAndRenderAnalytics() {
      const data = await this.apiFetch('/api/ml/analytics');
      const s = data.ml_summary;
      const skills = data.skill_stats;
      const pairs = data.nlp_top_pairs || [];

      const activeStrat = data.active_strategy || { id: 'balanced', title: '均衡效率模式', target_retention: 0.80 };
      const strategies = data.strategies || [];
      const targetPct = Math.round((activeStrat.target_retention || 0.80) * 100);

      const headerEl = document.getElementById('mlActiveModelHeader');
      if (headerEl) headerEl.innerText = `目前學習節奏：${activeStrat.title}（系統會依你的答題表現動態調整複習時機）`;
      document.getElementById('mlStatSamples').innerText = s.real_samples;
      document.getElementById('mlStatAccuracy').innerText = s.online_accuracy !== null ? `${s.online_accuracy}%` : '開始練習後顯示';
      const confScore = s.online_brier_score !== null ? `${Math.max(0, Math.round((1 - s.online_brier_score) * 100))} 分` : '—';
      document.getElementById('mlStatConfidence').innerText = confScore;
      const speechEl = document.getElementById('mlStatSpeechConf');
      if (speechEl) {
        speechEl.innerText = data.avg_speech_confidence !== null && data.avg_speech_confidence !== undefined
          ? `${data.avg_speech_confidence}%`
          : '—';
      }
      const techBrier = document.getElementById('techOnlineBrier');
      if (techBrier) techBrier.innerText = s.online_brier_score !== null ? s.online_brier_score : '—';
      const legendEl = document.getElementById('curveThresholdLegend');
      if (legendEl) legendEl.innerText = `--- 建議複習線 (${targetPct}%)`;

      // 1. 白話文：AI 自動偵測之專屬訓練強度（不再需要手動切換）
      const coachEl = document.getElementById('plainCoachCards');
      if (coachEl) {
        const stages = [
          { id: 'conservative', icon: '🐢', name: '穩健紮根', hint: '放慢步調・打穩基礎' },
          { id: 'balanced', icon: '⚖️', name: '均衡實戰', hint: '標準節奏・穩定成長' },
          { id: 'intensive', icon: '🚀', name: '進階挑戰', hint: '高混淆字・極限考場' }
        ];
        const stageStrip = stages.map(st => {
          const isAct = st.id === activeStrat.id;
          return `
            <div class="rounded-xl p-2.5 border text-center ${isAct ? 'border-[#1E5B47] bg-[#ECF5F1] text-[#174939]' : 'border-[#E5DCCD] bg-[#FAF6F0] text-stone-400'}">
              <div class="text-base leading-none">${st.icon}</div>
              <div class="text-xs font-bold mt-1">${st.name}</div>
              <div class="text-[10px] mt-0.5">${isAct ? '● 目前套用' : st.hint}</div>
            </div>`;
        }).join('');
        const autoReason = activeStrat.auto_reason || '系統會持續依你的答題表現自動調整最合適的題目難度與複習步調。';
        coachEl.innerHTML = `
          <div class="grid grid-cols-3 gap-2">${stageStrip}</div>
          <div class="rounded-xl bg-[#F6F1E9] border border-[#E5DCCD] p-3 text-xs text-stone-700 leading-relaxed">
            🤖 <strong>系統自動調校說明：</strong>${escapeHtml(autoReason)}
          </div>`;
      }

      // 2. 白話文：影響記憶的因素（如實呈現迴歸係數方向，避免小樣本共線性造成誤導）
      const factorsEl = document.getElementById('plainMemoryFactors');
      if (factorsEl) {
        const topFactors = [...s.feature_weights].sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)).slice(0, 6);
        factorsEl.innerHTML = topFactors.map(fw => {
          const isPos = fw.direction === 'positive';
          return `
            <div class="flex items-start gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200/80">
              <span class="mt-0.5 px-2 py-0.5 rounded-md text-[11px] font-bold shrink-0 whitespace-nowrap ${isPos ? 'bg-teal-100 text-teal-800' : 'bg-rose-100 text-rose-700'}">
                ${isPos ? '有助記憶' : '易忘提醒'}
              </span>
              <div>
                <div class="text-xs font-bold text-slate-900">${escapeHtml(fw.label)}</div>
                <div class="text-xs text-slate-500 mt-0.5">${escapeHtml(fw.desc)}</div>
              </div>
            </div>`;
        }).join('');
      }

      // 3. 白話文：四科能力建議
      document.getElementById('mlSkillBreakdown').innerHTML = Object.entries(skills).map(([k, v]) => `
        <div class="bg-slate-50 border border-slate-200 rounded-xl p-3 text-center">
          <div class="text-xs font-semibold text-slate-500">${k}力練習</div>
          <div class="text-xl font-bold text-slate-900 mt-1">${v.accuracy !== null ? v.accuracy + '%' : '—'}</div>
          <div class="text-[11px] text-slate-400">已練 ${v.total} 題</div>
        </div>`).join('');

      const adviceEl = document.getElementById('plainSkillAdvice');
      if (adviceEl) {
        const practiced = Object.entries(skills).filter(([, v]) => v.total > 0);
        if (practiced.length === 0) {
          adviceEl.innerHTML = '🌱 開始完成第一單元的練習後，AI 會在這裡用白話告訴你哪一科最強、哪一科建議多加強！';
        } else {
          practiced.sort((a, b) => (a[1].accuracy ?? 0) - (b[1].accuracy ?? 0));
          const weakest = practiced[0];
          const strongest = practiced[practiced.length - 1];
          adviceEl.innerHTML = `💡 <strong>AI 小建議：</strong>目前你的「<strong>${strongest[0]}力</strong>」表現最穩（${strongest[1].accuracy}%）；建議下一次練習多留意「<strong>${weakest[0]}力</strong>」（目前 ${weakest[1].accuracy}%），放慢語速或搭配例句效果會更好！`;
        }
      }

      // 4. 開發者技術設計頁（位於「使用說明」下半部）
      const benchBody = document.getElementById('mlBenchmarkBody');
      if (benchBody) {
        benchBody.innerHTML = (s.model_benchmark || []).map(m => `
          <tr class="border-t border-slate-100 ${m.is_active ? 'bg-indigo-50/50' : ''}">
            <td class="py-3 px-3">
              <div class="font-bold text-slate-900 text-xs sm:text-sm">${escapeHtml(m.name)}</div>
              <div class="text-[11px] text-slate-400">${escapeHtml(m.arch)}</div>
            </td>
            <td class="py-3 px-2 text-xs font-semibold text-slate-600">${escapeHtml(m.category)}</td>
            <td class="py-3 px-2 font-mono font-bold text-indigo-700 text-xs sm:text-sm">${m.roc_auc}</td>
            <td class="py-3 px-2 font-mono font-semibold text-slate-700 text-xs">${m.val_accuracy}%</td>
            <td class="py-3 px-2 font-mono text-teal-700 text-xs">${m.brier_score}</td>
            <td class="py-3 px-2 font-mono text-slate-500 text-xs">${m.log_loss}</td>
            <td class="py-3 px-2 text-right">
              ${m.is_active
                ? `<span class="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[11px] font-semibold">使用中</span>`
                : `<button onclick="app.switchActiveModel('${m.id}')" class="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-indigo-400 text-slate-700 text-[11px] font-semibold">切換推論</button>`
              }
            </td>
          </tr>`).join('');
      }

      this.renderForgettingCurveSvg(s.forgetting_curves, targetPct);

      const nlpEl = document.getElementById('nlpTopPairsList');
      if (nlpEl) {
        nlpEl.innerHTML = pairs.map(p => `
          <div class="flex items-center justify-between p-2.5 rounded-xl bg-slate-50 border border-slate-200/80 text-xs">
            <div class="truncate">
              <span class="font-bold text-slate-900">${escapeHtml(p.word_a)}</span>
              <span class="text-slate-400 mx-1.5">↔</span>
              <span class="font-bold text-slate-900">${escapeHtml(p.word_b)}</span>
            </div>
            <span class="font-mono font-bold text-indigo-600 shrink-0 ml-2">cos ${p.cosine_similarity}</span>
          </div>`).join('');
      }

      const fwEl = document.getElementById('mlFeatureWeightsList');
      if (fwEl) {
        fwEl.innerHTML = s.feature_weights.map(fw => {
          const pct = Math.max(8, Math.round(fw.normalized * 100));
          const isPos = fw.direction === 'positive';
          return `
            <div class="space-y-1">
              <div class="flex items-center justify-between text-xs">
                <span class="font-semibold text-slate-800">${escapeHtml(fw.label)}</span>
                <span class="font-mono text-[11px]"><span class="${isPos ? 'text-teal-700' : 'text-rose-600'} font-bold">${fw.weight >= 0 ? '+' : ''}${fw.weight}</span> <span class="text-slate-400 ml-1">(RF ${fw.rf_importance}%)</span></span>
              </div>
              <div class="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                <div class="h-full rounded-full ${isPos ? 'bg-teal-500' : 'bg-rose-500'}" style="width: ${pct}%;"></div>
              </div>
              <div class="text-[11px] text-slate-400">${escapeHtml(fw.desc)}</div>
            </div>`;
        }).join('');
      }
    }

    renderForgettingCurveSvg(curves, thresholdPct = 80) {
      const thEl = document.getElementById('plainCurveThresholdPct');
      if (thEl) thEl.innerText = `${thresholdPct}%`;
      const container = document.getElementById('forgettingCurveSvgBox');
      if (!container || !curves) return;
      const W = 520, H = 210, padL = 42, padR = 16, padT = 16, padB = 30;
      const plotW = W - padL - padR, plotH = H - padT - padB;
      const toX = d => padL + (d / 30) * plotW;
      const toY = p => padT + (1 - p / 100) * plotH;
      const makePath = pts => pts.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${toX(pt.day).toFixed(1)} ${toY(pt.prob).toFixed(1)}`).join(' ');

      container.innerHTML = `
        <svg viewBox="0 0 ${W} ${H}" class="w-full h-auto">
          ${[20, 40, 60, 80, 100].map(p => `
            <line x1="${padL}" y1="${toY(p)}" x2="${W - padR}" y2="${toY(p)}" stroke="#e2e8f0" stroke-width="1"/>
            <text x="${padL - 8}" y="${toY(p) + 4}" text-anchor="end" font-size="10" fill="#64748b">${p}%</text>
          `).join('')}
          <line x1="${padL}" y1="${toY(thresholdPct)}" x2="${W - padR}" y2="${toY(thresholdPct)}" stroke="#C45733" stroke-dasharray="5 4" stroke-width="2"/>
          <text x="${W - padR - 4}" y="${toY(thresholdPct) - 5}" text-anchor="end" font-size="10" font-weight="bold" fill="#A64526">複習警戒線 ${thresholdPct}%</text>
          ${[0, 5, 10, 15, 20, 25, 30].map(d => `<text x="${toX(d)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#78716C">D${d}</text>`).join('')}
          <path d="${makePath(curves.stable_word)}" fill="none" stroke="#1E5B47" stroke-width="3" stroke-linecap="round"/>
          <path d="${makePath(curves.new_word)}" fill="none" stroke="#C45733" stroke-width="3" stroke-linecap="round"/>
          ${curves.stable_word.map(pt => `<circle cx="${toX(pt.day)}" cy="${toY(pt.prob)}" r="3.5" fill="#1E5B47"/>`).join('')}
          ${curves.new_word.map(pt => `<circle cx="${toX(pt.day)}" cy="${toY(pt.prob)}" r="3.5" fill="#C45733"/>`).join('')}
        </svg>`;
    }

    async switchStudyStrategy(strategyId) {
      try {
        await this.apiFetch('/api/strategy/select', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ strategy_id: strategyId })
        });
        await this.fetchBootstrap();
        await this.loadAndRenderAnalytics();
        soundFx.playPop();
        this.showToast('已切換學習策略', 'success');
      } catch (err) {
        this.showToast(err.message || '此難度策略需金會員或白金會員解鎖', 'warning');
      }
    }

    // ==================== 我的頁：會員分級・點數兌換・每週單字量 ====================
    openPaceSheet() {
      const modal = document.getElementById('paceSheetModal');
      const list = document.getElementById('paceOptionsList');
      if (!modal || !list) return;
      const me = this.me || { tier: 'silver', weekly_pace: 10, pending_weekly_pace: null, allowed_paces: [10] };
      const curPace = Number(me.weekly_pace || 10);
      const pendingPace = me.pending_weekly_pace ? Number(me.pending_weekly_pace) : null;
      const options = [
        { pace: 10, title: '每週期 10 字 · 輕鬆節奏', desc: '約 10 分鐘／關，免費銀會員即可完整使用' },
        { pace: 20, title: '每週期 20 字 · 進階加速', desc: '自動拆分 2 節（每節 ≤ 16 題），金／白金會員專享' },
        { pace: 30, title: '每週期 30 字 · 衝刺考期', desc: '自動拆分多節訓練，快速累積詞彙量，金／白金會員專享' }
      ];
      const notice = `
        <div class="rounded-xl bg-[#ECF5F1] border border-[#B7D7CA] px-3 py-2.5 text-xs text-[#174939] leading-relaxed">
          💡 切換字數將於<strong>下個週期生效</strong>（不必等滿 7 天，只要練完本週期 7 關就會自動切換！本週期進度完全保留不歸零）。
        </div>`;
      list.innerHTML = notice + options.map(opt => {
        const allowed = (me.allowed_paces || [10]).includes(opt.pace);
        const isCurrent = curPace === opt.pace;
        const isPending = pendingPace === opt.pace && pendingPace !== curPace;
        const badgeText = isPending ? '已預約下週期' : isCurrent ? (pendingPace ? '本週期使用中' : '使用中') : allowed ? '預約下週期' : '🔒 金/白金';
        const badgeCls = isPending
          ? 'bg-[#C45733] text-white'
          : isCurrent ? 'bg-[#1E5B47] text-white'
          : allowed ? 'bg-stone-100 text-stone-700' : 'bg-[#FDF2EE] text-[#A64526]';
        return `
          <button type="button" onclick="app.selectWeeklyPace(${opt.pace}, ${allowed})" class="w-full min-h-[64px] text-left p-3.5 rounded-2xl border transition flex items-center justify-between gap-3 ${
            isPending ? 'border-[#C45733] bg-[#FDF2EE] ring-2 ring-[#C45733]/15' : isCurrent ? 'border-[#1E5B47] bg-[#ECF5F1] ring-2 ring-[#1E5B47]/15' : allowed ? 'border-[#E5DCCD] bg-white hover:border-[#1E5B47]' : 'border-[#E5DCCD] bg-stone-50 opacity-85'
          }">
            <div>
              <div class="text-sm font-bold text-stone-900">${opt.title}</div>
              <div class="text-xs text-stone-500 mt-0.5">${opt.desc}</div>
            </div>
            <span class="px-2.5 py-1 rounded-full text-xs font-bold whitespace-nowrap ${badgeCls}">${badgeText}</span>
          </button>`;
      }).join('');
      modal.classList.remove('hidden');
    }

    closePaceSheet() {
      document.getElementById('paceSheetModal')?.classList.add('hidden');
    }

    async selectWeeklyPace(pace, allowed) {
      if (!allowed) {
        this.closePaceSheet();
        this.showScreen('profile');
        this.showToast(`每週 ${pace} 字需金／白金會員，累積 250 點可兌換 1 週金會員體驗！`, 'warning');
        return;
      }
      this.closePaceSheet();
      try {
        const res = await this.apiFetch('/api/me/pace', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pace })
        });
        if (res.me) this.me = res.me;
        await this.fetchBootstrap();
        this.renderTopMetrics();
        if (this.currentScreen === 'profile') await this.loadAndRenderProfile();
        soundFx.playCorrect();
        this.showToast(res.message || `已預約下個週期改為 ${pace} 字，練完本週期 7 關即自動切換！`, 'success');
      } catch (err) {
        this.showToast(err.message || '調整失敗', 'error');
      }
    }

    async loadAndRenderProfile() {
      try {
        const data = await this.apiFetch('/api/rewards/summary');
        const me = data.me || this.me || { tier: 'silver', tier_label: '銀', weekly_pace: 10, can_redeem_gold: true };
        const rewards = data.rewards || this.progress.rewards || { level: 1, available_passes: 0, points_balance: 0 };
        const pts = rewards.points_balance ?? 0;

        const card = document.getElementById('profileTierCard');
        if (card) {
          card.classList.remove('tier-silver', 'tier-gold', 'tier-platinum');
          card.classList.add(`tier-${me.tier || 'silver'}`);
        }
        const tierNames = { silver: '銀會員（免費版）', gold: '金會員（點數兌換）', platinum: '白金會員（全功能）' };
        const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.innerText = v; };
        setTxt('profileTierName', tierNames[me.tier] || '銀會員');
        setTxt('profileLevelPill', `Lv.${rewards.level || 1}`);
        if (me.tier === 'platinum' && me.platinum_until) {
          setTxt('profileTierExpiry', `白金效期至 ${me.platinum_until.slice(0, 10)} · 已解鎖 10/20/30 字、魔鬼模式與 Azure 評分`);
        } else if (me.tier === 'gold' && me.gold_until) {
          const leftW = Number(me.gold_accelerated_weeks_left || 0);
          const quotaTxt = leftW > 0 ? `剩餘 ${leftW} 週次 20／30 字加速體驗` : '本次 1 週加速體驗已完成（升級白金可不限週次）';
          setTxt('profileTierExpiry', `金會員效期至 ${me.gold_until.slice(0, 10)} · ${quotaTxt}`);
        } else {
          setTxt('profileTierExpiry', '無期限 · 免費享有完整 7 天聽說讀寫與 AI 記憶排程');
        }
        const pStat = me.pending_weekly_pace && me.pending_weekly_pace !== me.weekly_pace
          ? `${me.weekly_pace || 10}→${me.pending_weekly_pace} 字`
          : `${me.weekly_pace || 10} 字`;
        setTxt('profilePaceStat', pStat);
        setTxt('profilePointsStat', `${pts} 點`);
        setTxt('profileRestStat', `${rewards.available_passes || 0} 張`);
        setTxt('profilePointsBadge', `${pts} 點`);
        const expHint = document.getElementById('profilePointsExpiryHint');
        if (expHint) {
          if (pts > 0 && rewards.next_expiry_date) {
            const soonTxt = rewards.expiring_soon_points > 0 ? `（7 天內將到期 ${rewards.expiring_soon_points} 點）` : '';
            expHint.innerText = `點數效期 60 天 · 最快到期日：${rewards.next_expiry_date}${soonTxt}`;
          } else {
            expHint.innerText = '點數自獲得日起 60 天內有效';
          }
        }
        const consentEl = document.getElementById('consentAiCheckbox');
        if (consentEl) consentEl.checked = Boolean(me.consent_ai_training);
        const devBar = document.getElementById('devTierSwitchBar');
        const adminBar = document.getElementById('adminKeyUnlockBar');
        const isDev = Boolean(this.me?.dev_mode);
        if (devBar) devBar.classList.toggle('hidden', !isDev);
        if (adminBar) adminBar.classList.toggle('hidden', isDev || !this.me?.admin_key_enabled);
        this.renderReminderCard();

        const redeemBtn = document.getElementById('btnRedeemGold1d');
        if (redeemBtn) {
          if (me.tier === 'platinum') {
            redeemBtn.disabled = true;
            redeemBtn.innerText = '您已是白金會員（無須兌換金會員）';
          } else if (me.tier === 'gold') {
            redeemBtn.disabled = true;
            redeemBtn.innerText = '✓ 金會員效期使用中（到期後可再兌換）';
          } else if (pts < 250) {
            redeemBtn.disabled = true;
            redeemBtn.innerText = `還差 ${250 - pts} 點可兌換 1 週金會員`;
          } else {
            redeemBtn.disabled = false;
            redeemBtn.innerText = '✨ 250 點兌換 1 週（7天）金會員';
          }
        }

        const ledgerEl = document.getElementById('profilePointsLedger');
        if (ledgerEl) {
          const rows = data.ledger || [];
          const reasonLabels = { levelup: '升級獎勵', streak: '連勝里程碑', redeem_gold: '兌換金會員', momentum_bonus: '加碼鍛鍊獎勵', weekly_echo: '週回音獎勵' };
          ledgerEl.innerHTML = rows.length === 0
            ? '<div class="text-stone-400 py-2">尚無點數紀錄，完成單元升級即可獲得點數！</div>'
            : rows.map(r => `
                <div class="flex items-center justify-between py-1.5 px-2.5 rounded-lg bg-[#F6F1E9] border border-[#E5DCCD]/60">
                  <span>${escapeHtml(reasonLabels[r.reason] || r.reason)} <span class="text-stone-400 ml-1">${escapeHtml((r.created_at || '').slice(0, 10))}</span>${r.delta > 0 && r.expires_at ? `<span class="text-[10px] text-stone-400 ml-1">(${escapeHtml(r.expires_at.slice(0, 10))}到期)</span>` : ''}</span>
                  <span class="font-mono font-bold ${r.delta >= 0 ? 'text-[#1E5B47]' : 'text-[#C45733]'}">${r.delta >= 0 ? '+' : ''}${r.delta} 點</span>
                </div>`).join('');
        }
      } catch (err) {
        this.showToast(err.message || '載入會員資料失敗', 'error');
      }
    }

    async devSwitchTier(tier) {
      try {
        const res = await this.apiFetch('/api/dev/set-tier', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tier })
        });
        if (res.me) this.me = res.me;
        await this.fetchBootstrap();
        await this.loadAndRenderProfile();
        soundFx.playPop();
        const names = { silver: '銀會員（免費）', gold: '金會員（點數兌換）', platinum: '白金會員（全功能）' };
        this.showToast(`已切換為測試身分：${names[tier] || tier}`, 'success');
      } catch (err) {
        this.showToast(err.message || '切換失敗', 'error');
      }
    }

    async promptAdminPlatinum() {
      const key = window.prompt('請輸入部署時設定的開發者測試金鑰 (ECHORECALL_ADMIN_KEY)：');
      if (!key || !key.trim()) return;
      const tierRaw = (window.prompt('要切換成哪種方案？（輸入 platinum、gold 或 silver，預設 platinum）', 'platinum') || 'platinum').trim().toLowerCase();
      const tier = ['silver', 'gold', 'platinum'].includes(tierRaw) ? tierRaw : 'platinum';
      try {
        const res = await this.apiFetch('/api/admin/activate-tier', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ admin_key: key.trim(), tier })
        });
        if (res.me) this.me = res.me;
        await this.fetchBootstrap();
        await this.loadAndRenderProfile();
        soundFx.playVictory();
        const names = { silver: '銀會員（免費）', gold: '金會員', platinum: '白金會員（全功能）' };
        this.showToast(`已透過金鑰切換為：${names[tier] || tier}`, 'success');
      } catch (err) {
        this.showToast(err.message || '測試金鑰驗證失敗', 'error');
      }
    }

    async redeemGoldMember(weeks = 1) {
      this.showConfirm(
        `以 ${weeks * 250} 點兌換 ${weeks} 週（7 天）金會員？`,
        '兌換後 7 天內享 1 個完整週次的 20／30 字加速體驗（完成該週後下週自動回到 10 字；每 30 天限兌換 1 週；Azure 發音評分為白金專屬）。',
        async () => {
          try {
            const res = await this.apiFetch('/api/rewards/redeem', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ weeks })
            });
            if (res.me) this.me = res.me;
            await this.fetchBootstrap();
            await this.loadAndRenderProfile();
            soundFx.playVictory();
            if (navigator.vibrate) navigator.vibrate([20, 40, 25]);
            this.showToast(`🎉 兌換成功！已啟用 ${weeks} 週（7天）金會員`, 'success');
          } catch (err) {
            this.showToast(err.message || '兌換失敗', 'warning');
          }
        }
      );
    }

    // ==================== 真實連勝日曆・意見反饋・防呆重置・獎狀・授權 ====================
    openStreakCalendar() {
      const modal = document.getElementById('streakCalendarModal');
      const grid = document.getElementById('streakCalendarGrid');
      if (!modal || !grid) return;

      const todayStr = this.progress.today_date || new Date().toISOString().slice(0, 10);
      const [yStr, mStr] = todayStr.split('-');
      const year = Number(yStr);
      const month = Number(mStr); // 1-12
      const calDays = this.progress.calendar_days || {};

      const lbl = document.getElementById('streakCalMonthLabel');
      if (lbl) lbl.innerText = `${year} 年 ${month} 月`;
      const stEl = document.getElementById('calStreakDays');
      if (stEl) stEl.innerText = this.progress.streak || 0;
      const wkEl = document.getElementById('calWeeklyWords');
      if (wkEl) wkEl.innerText = this.progress.weekly_words_practiced || 0;

      const firstDay = new Date(year, month - 1, 1);
      const startOffset = (firstDay.getDay() + 6) % 7; // Monday = 0
      const daysInMonth = new Date(year, month, 0).getDate();

      let cells = '';
      for (let i = 0; i < startOffset; i++) {
        cells += '<div class="h-10"></div>';
      }
      for (let d = 1; d <= daysInMonth; d++) {
        const key = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const info = calDays[key];
        const isToday = key === todayStr;
        const practiced = info && (info.units > 0 || info.words > 0);
        const isRest = info && info.is_rest && !practiced;
        let cls = 'bg-[#FAF6F0] text-stone-600';
        let sub = '';
        if (practiced) {
          cls = 'bg-[#1E5B47] text-white font-bold shadow-xs';
          sub = info.words ? `${info.words}字` : '✓';
        } else if (isRest) {
          cls = 'bg-[#C45733] text-white font-bold';
          sub = '休';
        }
        const ring = isToday ? 'ring-2 ring-[#1E5B47] ring-offset-1' : '';
        cells += `
          <div title="${key}${practiced ? `：已練 ${info.words || 0} 字` : isRest ? '：使用休息券' : ''}" class="h-11 rounded-xl flex flex-col items-center justify-center leading-tight ${cls} ${ring}">
            <span class="text-xs">${d}</span>
            ${sub ? `<span class="text-[9px] opacity-90">${sub}</span>` : ''}
          </div>`;
      }
      grid.innerHTML = cells;
      modal.classList.remove('hidden');
      soundFx.playPop();
    }

    openFeedbackModal() {
      const msgEl = document.getElementById('feedbackMessage');
      if (msgEl) msgEl.value = '';
      document.getElementById('feedbackModal')?.classList.remove('hidden');
    }

    async submitFeedback() {
      const cat = document.getElementById('feedbackCategory')?.value || '功能建議';
      const msgEl = document.getElementById('feedbackMessage');
      const message = (msgEl?.value || '').trim();
      if (message.length < 3) {
        this.showToast('請輸入至少 3 個字的建議或回報內容', 'warning');
        return;
      }
      try {
        const res = await this.apiFetch('/api/feedback', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ category: cat, message })
        });
        document.getElementById('feedbackModal')?.classList.add('hidden');
        if (msgEl) msgEl.value = '';
        soundFx.playCorrect();
        this.showToast(res.message || '感謝您的回饋，我們已收到並記錄！', 'success');
      } catch (err) {
        this.showToast(err.message || '送出失敗，請稍後再試', 'error');
      }
    }

    openResetGuardModal() {
      const btn = document.getElementById('btnConfirmResetExec');
      if (this._resetCountdownTimer) {
        clearInterval(this._resetCountdownTimer);
        this._resetCountdownTimer = null;
      }
      let secLeft = 5;
      if (btn) {
        btn.disabled = true;
        btn.innerText = `確認清空 (${secLeft}s)`;
      }
      document.getElementById('resetGuardModal')?.classList.remove('hidden');
      this._resetCountdownTimer = setInterval(() => {
        secLeft -= 1;
        if (secLeft <= 0) {
          clearInterval(this._resetCountdownTimer);
          this._resetCountdownTimer = null;
          if (btn) {
            btn.disabled = false;
            btn.innerText = '確認清空';
          }
        } else if (btn) {
          btn.innerText = `確認清空 (${secLeft}s)`;
        }
      }, 1000);
    }

    closeResetGuardModal() {
      if (this._resetCountdownTimer) {
        clearInterval(this._resetCountdownTimer);
        this._resetCountdownTimer = null;
      }
      document.getElementById('resetGuardModal')?.classList.add('hidden');
    }

    async executeResetSession() {
      const btn = document.getElementById('btnConfirmResetExec');
      if (btn && btn.disabled) return;
      this.closeResetGuardModal();
      try {
        await this.apiFetch('/api/session/reset', { method: 'POST' });
        await this.fetchBootstrap();
        if (this.currentScreen === 'profile') await this.loadAndRenderProfile();
        if (this.currentScreen === 'analytics') await this.loadAndRenderAnalytics();
        if (this.currentScreen === 'lexicon') this.renderLexiconGrid();
        soundFx.playPop();
        this.showToast('已清空所有學習紀錄並重新開始', 'info');
      } catch (err) {
        this.showToast(err.message || '清空失敗', 'error');
      }
    }

    async openCertificateModal() {
      try {
        const cert = await this.apiFetch('/api/rewards/certificate');
        const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.innerText = v; };
        setTxt('certIssuedDate', `頒發日期：${cert.issued_date || '--'} · Lv.${cert.level || 1}`);
        setTxt('certPraiseMsg', cert.praise || '恭喜您持續累積英文實力！');
        setTxt('certLearnedWords', `${cert.learned_words || 0} 字`);
        setTxt('certStreak', `${cert.streak || 0} 天`);
        setTxt('certAccuracy', `${cert.overall_accuracy || 0}%`);
        const skillBox = document.getElementById('certSkillSummary');
        if (skillBox && cert.skill_stats) {
          skillBox.innerHTML = Object.entries(cert.skill_stats).map(([k, v]) => `
            <div class="bg-[#FAF6F0] border border-[#E5DCCD] rounded-lg px-2.5 py-2 flex items-center justify-between">
              <span class="font-semibold text-stone-700">${escapeHtml(k)}力</span>
              <span class="font-bold text-[#1E5B47]">${v.accuracy !== null && v.accuracy !== undefined ? v.accuracy + '%' : '待解鎖'} <span class="text-[10px] text-stone-400">(${v.total}題)</span></span>
            </div>`).join('');
        }
        document.getElementById('certificateModal')?.classList.remove('hidden');
        soundFx.playVictory();
      } catch (err) {
        this.showToast(err.message || '專屬學習成就獎狀與診斷報表為白金會員專屬權益', 'warning');
      }
    }

    // ==================== 每日鍛鍊提醒（依前一天練習時間提前 3 小時） ====================
    getReminderTimeInfo() {
      const lastTime = this.progress?.last_practice_time || null;
      const suggested = this.progress?.suggested_reminder_time || '19:00';
      const enabled = localStorage.getItem('echorecall_reminder_enabled') === '1';
      return { lastTime, suggested, enabled };
    }

    renderReminderCard() {
      const { lastTime, suggested, enabled } = this.getReminderTimeInfo();
      const badge = document.getElementById('reminderTimeBadge');
      const desc = document.getElementById('reminderScheduleDesc');
      const btn = document.getElementById('btnToggleReminder');
      if (badge) badge.innerText = `每日 ${suggested}`;
      if (desc) {
        desc.innerText = lastTime
          ? `您上次鍛鍊時間為 ${lastTime}，系統已自動往前推 3 小時，排定於 ${suggested} 提醒您回來鍛鍊！`
          : `完成第一次鍛鍊後，系統會自動依您前一天練習的時間往前推 3 小時排定提醒（目前預設 ${suggested}）。`;
      }
      if (btn) {
        if (enabled) {
          btn.className = 'flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-[#ECF5F1] border border-[#1E5B47] text-[#1E5B47] font-bold text-xs transition';
          btn.innerText = `✓ 提醒已開啟（${suggested}）`;
        } else {
          btn.className = 'flex-1 min-h-[44px] px-3.5 py-2 rounded-xl bg-[#1E5B47] hover:bg-[#174939] text-white font-bold text-xs transition';
          btn.innerText = '🔔 開啟每日提醒通知';
        }
      }
    }

    async toggleDailyReminder() {
      const { suggested, enabled } = this.getReminderTimeInfo();
      if (enabled) {
        localStorage.setItem('echorecall_reminder_enabled', '0');
        if (this._reminderTimer) { clearTimeout(this._reminderTimer); this._reminderTimer = null; }
        this.renderReminderCard();
        this.showToast('已關閉每日通知提醒', 'info');
        return;
      }
      if (!('Notification' in window)) {
        this.showToast('此瀏覽器不支援網頁推播，建議改點「📅 加入行事曆」設定每日提醒！', 'warning');
        return;
      }
      let perm = Notification.permission;
      if (perm === 'default') {
        perm = await Notification.requestPermission();
      }
      if (perm !== 'granted') {
        this.showToast('您尚未允許通知權限，可至手機設定開啟，或點「📅 加入行事曆」設定每日提醒。', 'warning');
        return;
      }
      localStorage.setItem('echorecall_reminder_enabled', '1');
      this.renderReminderCard();
      this.scheduleDailyReminderTimer();
      soundFx.playCorrect();
      this.showToast(`🔔 已開啟每日提醒！將於 ${suggested}（前次練習前 3 小時）提醒您`, 'success');
      this.fireLocalNotification('EchoRecall 每日提醒已啟用', `我們會在每天 ${suggested}（您上次練習前 3 小時）提醒您回來聽回音！`);
    }

    async fireLocalNotification(title, body) {
      try {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.ready;
          if (reg && reg.showNotification) {
            await reg.showNotification(title, {
              body,
              icon: '/static/icons/icon-192.png',
              badge: '/static/icons/icon-192.png',
              tag: 'echorecall-daily-reminder'
            });
            return;
          }
        }
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(title, { body, icon: '/static/icons/icon-192.png' });
        }
      } catch (e) {}
    }

    scheduleDailyReminderTimer() {
      if (this._reminderTimer) { clearTimeout(this._reminderTimer); this._reminderTimer = null; }
      const { suggested, enabled } = this.getReminderTimeInfo();
      if (!enabled || !('Notification' in window) || Notification.permission !== 'granted') return;
      const [hh, mm] = suggested.split(':').map(Number);
      if (Number.isNaN(hh) || Number.isNaN(mm)) return;
      const now = new Date();
      const target = new Date();
      target.setHours(hh, mm, 0, 0);
      if (target <= now) target.setDate(target.getDate() + 1);
      const delayMs = target.getTime() - now.getTime();
      // setTimeout 最大安全間隔內排程（若 App 處於開啟或背景喚醒即準時觸發）
      if (delayMs > 0 && delayMs < 24 * 3600 * 1000 + 60000) {
        this._reminderTimer = setTimeout(() => {
          if ((this.progress?.today_units || 0) === 0) {
            this.fireLocalNotification(
              '🌊 該回來聽回音囉！',
              `距離您上次鍛鍊時段還有 3 小時，花 10 分鐘完成今天的聲波關卡吧！`
            );
          }
          this.scheduleDailyReminderTimer();
        }, delayMs);
      }
    }

    downloadReminderIcs() {
      const { suggested } = this.getReminderTimeInfo();
      const [hh, mm] = suggested.split(':').map(s => s.padStart(2, '0'));
      const now = new Date();
      const y = now.getFullYear();
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(now.getDate()).padStart(2, '0');
      const dtStart = `${y}${m}${d}T${hh}${mm}00`;
      const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//EchoRecall//DailyReminder//ZH',
        'BEGIN:VEVENT',
        `UID:echorecall-daily-${Date.now()}@echorecall.app`,
        `DTSTART:${dtStart}`,
        'DURATION:PT15M',
        'RRULE:FREQ=DAILY',
        'SUMMARY:🌊 EchoRecall 每日英文鍛鍊（10分鐘）',
        'DESCRIPTION:趁著記憶回音最清晰的時候，花 10 分鐘完成今天的聲波關卡！',
        'BEGIN:VALARM',
        'TRIGGER:PT0M',
        'ACTION:DISPLAY',
        'DESCRIPTION:EchoRecall 每日鍛鍊時間到囉！',
        'END:VALARM',
        'END:VEVENT',
        'END:VCALENDAR'
      ].join('\r\n');
      const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `EchoRecall_每日提醒_${hh}${mm}.ics`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      soundFx.playPop();
      this.showToast(`已匯出每日 ${suggested} 行事曆提醒，點開檔案即可加入手機行事曆！`, 'success');
    }

    async toggleAiConsent(consented) {
      try {
        const res = await this.apiFetch('/api/me/consent', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ consent_ai_training: Boolean(consented) })
        });
        if (res.me) this.me = res.me;
        soundFx.playPop();
        this.showToast(res.message || (consented ? '已同意匿名學習資料授權' : '已取消學習資料授權'), 'success');
      } catch (err) {
        this.showToast(err.message || '更新授權設定失敗', 'error');
      }
    }

    async switchActiveModel(modelId) {
      await this.apiFetch('/api/ml/select-model', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_id: modelId })
      });
      await this.fetchBootstrap();
      await this.loadAndRenderAnalytics();
      soundFx.playPop();
    }

    async triggerMlRetrain() {
      const btn = document.getElementById('btnRetrainModel');
      if (btn) btn.innerText = '三模型重訓中...';
      await this.apiFetch('/api/ml/retrain', { method: 'POST' });
      await this.fetchBootstrap();
      await this.loadAndRenderAnalytics();
      soundFx.playCorrect();
      if (btn) btn.innerText = '✓ 三模型重訓完成';
    }

    // ==================== 詞彙總表 ====================
    setLexiconTab(tab) {
      this.lexiconTab = tab;
      ['currentWeek', 'gov_real', 'toeic_new'].forEach(t => {
        const b = document.getElementById(`lexTab_${t}`);
        if (!b) return;
        b.className = t === tab
          ? 'px-3.5 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold shrink-0'
          : 'px-3.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 text-xs font-semibold shrink-0 hover:bg-slate-50';
      });
      this.renderLexiconGrid();
    }

    renderLexiconGrid() {
      const grid = document.getElementById('lexiconGrid');
      if (!grid) return;
      const kw = (document.getElementById('lexiconSearch')?.value || '').trim().toLowerCase();
      let list;
      if (kw) {
        // 有輸入關鍵字時跨全詞庫（高考＋多益）搜尋，避免因預設在「本週」分頁而查不到單字
        const seen = new Set();
        list = [...(this.tracks.gov_real?.words || []), ...(this.tracks.toeic_new?.words || [])].filter(v => {
          if (seen.has(v.id)) return false;
          seen.add(v.id);
          return true;
        });
      } else {
        list = this.lexiconTab === 'currentWeek' ? this.getWeekWords()
          : this.lexiconTab === 'gov_real' ? (this.tracks.gov_real?.words || [])
          : (this.tracks.toeic_new?.words || []);
      }

      const filtered = list.filter(v => !kw || (v.word || '').toLowerCase().includes(kw) || (v.zh || '').includes(kw) || (v.sentence || '').toLowerCase().includes(kw) || (v.examRef || '').toLowerCase().includes(kw));
      if (filtered.length === 0) {
        grid.innerHTML = `
          <div class="sm:col-span-2 bg-white border border-slate-200 rounded-2xl p-8 text-center space-y-3">
            <div class="text-sm font-bold text-slate-800">找不到符合「${escapeHtml(kw)}」的單字</div>
            <p class="text-xs text-slate-500">可嘗試改用其他關鍵字，或切換上方詞庫分類。</p>
            <button type="button" onclick="const inp=document.getElementById('lexiconSearch'); if(inp){inp.value='';} app.renderLexiconGrid();" class="min-h-[40px] px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold">清除搜尋條件</button>
          </div>`;
        return;
      }
      grid.innerHTML = filtered.map(v => {
        const pct = Math.round((v.predicted_recall || 0.5) * 100);
        const badgeCls = pct >= 80 ? 'bg-teal-50 text-teal-700 border-teal-200' : 'bg-amber-50 text-amber-800 border-amber-200';
        return `
          <div class="bg-white border border-slate-200 rounded-2xl p-4 space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <span class="text-lg font-bold text-slate-900">${escapeHtml(v.word)}</span>
                <span class="text-xs font-mono text-slate-500 ml-1.5">${escapeHtml(v.phonetic)}</span>
                <span class="ml-1.5 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-xs font-semibold">${escapeHtml(v.pos)}</span>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <span class="px-2 py-0.5 rounded-md border text-xs font-semibold ${badgeCls}">熟悉度 ${pct}%</span>
                <button type="button" aria-label="播放 ${escapeHtml(v.word)} 發音" onclick="app.speakWord('${escapeJs(v.word)}', this)" class="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl bg-slate-100 hover:bg-indigo-50 text-indigo-600 text-sm">🔊</button>
              </div>
            </div>
            <div class="flex items-center justify-between text-xs"><span class="text-sm font-semibold text-indigo-700">${escapeHtml(v.zh)}</span><span class="text-slate-400">${escapeHtml(v.examRef)}</span></div>
            <div class="text-xs text-slate-600 bg-slate-50 p-2.5 rounded-xl border border-slate-100 space-y-1">
              <div class="text-slate-800 font-medium">“${escapeHtml(v.sentence)}”</div>
              <div class="text-slate-500">${escapeHtml(v.sentenceZh)}</div>
            </div>
          </div>`;
      }).join('');
    }

    // ==================== Azure 語音設定（選配個人金鑰） ====================
    openAzureModal() {
      const cfg = speechEngine.config;
      document.getElementById('azureEnabledToggle').checked = cfg.enabled;
      document.getElementById('azureKeyInput').value = cfg.key || '';
      document.getElementById('azureRegionSelect').value = cfg.region || 'eastasia';
      document.getElementById('azureVoiceSelect').value = cfg.voiceName || 'en-US-JennyNeural';
      document.getElementById('azureTestFeedback').classList.add('hidden');
      document.getElementById('azureModal').classList.remove('hidden');
    }
    closeAzureModal() { document.getElementById('azureModal').classList.add('hidden'); }
    saveAzureSettings() {
      const enabled = document.getElementById('azureEnabledToggle').checked;
      const key = document.getElementById('azureKeyInput').value.trim();
      const region = document.getElementById('azureRegionSelect').value;
      const voiceName = document.getElementById('azureVoiceSelect').value;
      speechEngine.saveConfig({ enabled, key, region, voiceName });
      this.updateAzureBadge();
      const fb = document.getElementById('azureTestFeedback');
      fb.classList.remove('hidden');
      fb.className = 'text-xs font-semibold text-teal-800 bg-teal-50 p-3 rounded-xl border border-teal-200';
      fb.innerText = enabled && key ? `已啟用個人 Azure 語音 (${region})，Day 3 將自動使用 Azure 四維發音評分！` : '已維持免費瀏覽器語音（展示版模式）。';
    }
    async testAzureSettings() {
      const key = document.getElementById('azureKeyInput').value.trim();
      const region = document.getElementById('azureRegionSelect').value;
      const voiceName = document.getElementById('azureVoiceSelect').value;
      const fb = document.getElementById('azureTestFeedback');
      fb.classList.remove('hidden');
      if (!key) { fb.className = 'text-xs font-semibold text-rose-700 bg-rose-50 p-3 rounded-xl border border-rose-200'; fb.innerText = '請先填入您自行申請的 Azure Speech Key。'; return; }
      fb.className = 'text-xs font-semibold text-indigo-700 bg-indigo-50 p-3 rounded-xl border border-indigo-200'; fb.innerText = '正在測試 Azure 連線...';
      try {
        await speechEngine.testAzureConnection(key, region, voiceName);
        fb.className = 'text-xs font-semibold text-teal-800 bg-teal-50 p-3 rounded-xl border border-teal-200';
        fb.innerText = '連線成功！已聽到 Azure Neural 語音。';
      } catch (err) {
        fb.className = 'text-xs font-semibold text-rose-700 bg-rose-50 p-3 rounded-xl border border-rose-200';
        fb.innerText = err.message;
      }
    }
    updateAzureBadge() {
      const el = document.getElementById('navAzureBtn');
      if (el) el.innerHTML = `<span class="text-sm font-semibold text-stone-800">${speechEngine.isAzureReady() ? '🔊 語音設定（精細發音已啟用）' : '🔊 語音與發音設定'}</span><span class="text-xs text-stone-400">→</span>`;
    }

    // ==================== Whisper 多語自由測試區 ====================
    openWhisperLabModal() {
      this.isFreeWhisperRecording = false;
      const btn = document.getElementById('btnWhisperLabRecord');
      const status = document.getElementById('whisperLabStatus');
      if (btn) {
        btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
        btn.innerText = '🎙️';
      }
      if (status) {
        status.innerText = '點擊麥克風開始錄音（中文、英文、日文或任何語言皆可）';
      }
      document.getElementById('whisperLabModal')?.classList.remove('hidden');
    }

    closeWhisperLabModal() {
      if (this.isFreeWhisperRecording) {
        speechEngine.stopListening();
        this.isFreeWhisperRecording = false;
      }
      if (this._whisperLabAudioUrl) {
        URL.revokeObjectURL(this._whisperLabAudioUrl);
        this._whisperLabAudioUrl = null;
      }
      const audioEl = document.getElementById('whisperLabAudio');
      if (audioEl) {
        audioEl.pause();
        audioEl.removeAttribute('src');
      }
      document.getElementById('whisperLabModal')?.classList.add('hidden');
    }

    toggleFreeWhisperRecord() {
      const btn = document.getElementById('btnWhisperLabRecord');
      const status = document.getElementById('whisperLabStatus');
      const resultBox = document.getElementById('whisperLabResultBox');
      const langSelect = document.getElementById('whisperLabLangSelect');
      if (!btn || !status) return;

      if (this.isFreeWhisperRecording) {
        speechEngine.stopListening();
        this.isFreeWhisperRecording = false;
        btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
        btn.innerText = '🎙️';
        status.innerText = '⏳ 正在送交本機 Whisper 模型辨識...';
        return;
      }

      this.isFreeWhisperRecording = true;
      btn.className = 'mx-auto w-20 h-20 rounded-full bg-rose-600 animate-pulse text-white text-3xl flex items-center justify-center shadow-md transition';
      btn.innerText = '⏹️';
      status.innerText = '🔴 錄音中… 說完請再按一次紅色按鈕送出辨識';
      if (resultBox) resultBox.classList.add('hidden');

      const languageHint = langSelect ? langSelect.value : '';
      speechEngine.startFreeWhisperRecording(languageHint, {
        onTranscribing: () => {
          status.innerText = '🧠 Whisper turbo 多語解碼與信心評分中...';
        },
        onResult: (res) => {
          this.isFreeWhisperRecording = false;
          btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
          btn.innerText = '🎙️';
          status.innerText = '✅ 辨識完成！可點擊下方播放原音比對發音與收音';
          if (!resultBox) return;
          resultBox.classList.remove('hidden');

          if (this._whisperLabAudioUrl) {
            URL.revokeObjectURL(this._whisperLabAudioUrl);
          }
          this._whisperLabAudioUrl = res.audioUrl || null;
          const audioEl = document.getElementById('whisperLabAudio');
          if (audioEl && this._whisperLabAudioUrl) {
            audioEl.src = this._whisperLabAudioUrl;
          }

          const langBadge = document.getElementById('whisperLabLangBadge');
          const modelTag = document.getElementById('whisperLabModelTag');
          const transcriptEl = document.getElementById('whisperLabTranscript');
          const confEl = document.getElementById('whisperLabConfidence');
          const clarEl = document.getElementById('whisperLabClarity');
          const tipEl = document.getElementById('whisperLabDiagnosticTip');

          if (langBadge) langBadge.innerText = `偵測語言：${res.detected_language || 'unknown'}`;
          if (modelTag) modelTag.innerText = `Whisper ${res.model || 'turbo'}`;
          if (transcriptEl) transcriptEl.innerText = res.transcript ? `「${res.transcript}」` : '（未偵測到清晰語音內容）';
          if (confEl) confEl.innerText = `${res.confidence_pct ?? '--'}%`;
          if (clarEl) clarEl.innerText = `${res.clarity_pct ?? '--'}%`;
          if (tipEl) {
            const conf = Number(res.confidence_pct || 0);
            const clar = Number(res.clarity_pct || 0);
            if (!res.transcript || clar < 55) {
              tipEl.innerText = '💡 判讀建議：系統偵測到語音清晰度偏低或背景雜訊較多，建議先播放上方錄音，確認麥克風音量與環境安靜度。';
            } else if (conf < 70) {
              tipEl.innerText = '💡 判讀建議：Whisper 有聽到聲音但信心度偏低，可播放原音比對是否咬字較輕，或切換上方指定語言再測一次。';
            } else {
              tipEl.innerText = '💡 判讀建議：收音與模型解碼信心度良好！若轉錄文字與預期不同，可回放原音確認發音細節。';
            }
          }
        },
        onError: (msg) => {
          this.isFreeWhisperRecording = false;
          btn.className = 'mx-auto w-20 h-20 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white text-3xl flex items-center justify-center shadow-md transition';
          btn.innerText = '🎙️';
          status.innerText = `⚠️ ${msg}`;
        }
      });
    }
  }

  global.addEventListener('DOMContentLoaded', () => { global.app = new EchoRecallApp(); });
})(window);
