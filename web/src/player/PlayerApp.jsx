import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { io } from 'socket.io-client';
import { api } from '../api.js';
import { haptic, tg } from '../telegram.js';
import { speakPhrase, stopCallAudio } from '../voice.js';
import { playSound, stopSound } from '../sounds.js';
import { useToast } from '../components/Toast.jsx';
import TopBar from './TopBar.jsx';
import GameScreen from './GameScreen.jsx';
import WalletScreen from './WalletScreen.jsx';
import WithdrawScreen from './WithdrawScreen.jsx';
import LobbyScreen from './LobbyScreen.jsx';
import StreakWheel from './StreakWheel.jsx';
import DepositBonusCelebration from './DepositBonusCelebration.jsx';
import Logo from '../components/Logo.jsx';

const TOKEN_KEY = 'bingo_player_token';

export default function PlayerApp() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY));
  const [me, setMe] = useState(null);
  const [game, setGame] = useState(null);
  const [you, setYou] = useState(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [autoMarkBusy, setAutoMarkBusy] = useState(false);
  const [view, setView] = useState('lobby');
  const [activeGame, setActiveGame] = useState(null);
  const [authError, setAuthError] = useState('');
  const [streak, setStreak] = useState(null);
  const [streakLoading, setStreakLoading] = useState(true);
  const [depositBonus, setDepositBonus] = useState(null);
  const [voiceOn, setVoiceOn] = useState(() => localStorage.getItem('bingo_voice') !== 'off');
  const toast = useToast();
  const youRef = useRef(null);
  const gameRef = useRef(null);
  const voiceOnRef = useRef(null);
  const viewRef = useRef(view);
  const authStarted = useRef(false);
  const phoneAsked = useRef(false);
  const claimNoticeAt = useRef(0);
  const bonusNoticeRef = useRef({ key: '', at: 0 });

  youRef.current = you;
  gameRef.current = game;
  voiceOnRef.current = voiceOn;
  viewRef.current = view;
  const fishOpen = view === 'fish';

  const refreshMe = useCallback(async () => {
    const tk = localStorage.getItem(TOKEN_KEY);
    if (!tk) return;
    try {
      const data = await api('/api/me', { token: tk });
      setMe(data);
    } catch (err) {
      if (err.status === 401) {
        localStorage.removeItem(TOKEN_KEY);
        setToken(null);
        setAuthError('ክፍለ ጊዜዎ አልቋል። እባክዎ መተግበሪያውን ከቴሌግራም እንደገና ይክፈቱ።');
      }
    }
  }, []);

  const showDepositBonus = useCallback(
    (payload) => {
      const amount = Number(payload?.bonus) || 0;
      if (amount <= 0) return;
      const now = Date.now();
      // The verify response and the socket event can both arrive for the same
      // deposit; show the celebration once.
      const key = `${amount}:${payload?.depositAmount || ''}`;
      if (bonusNoticeRef.current.key === key && now - bonusNoticeRef.current.at < 8000) return;
      bonusNoticeRef.current = { key, at: now };
      setDepositBonus({ ...payload, bonus: amount });
      haptic('success');
      playSound('win', { volume: 0.5, enabled: voiceOnRef.current });
      refreshMe();
    },
    [refreshMe],
  );

  useEffect(() => {
    if (authStarted.current) return;
    authStarted.current = true;

    let cancelled = false;

    async function authenticate() {
      const initData = tg?.initData || '';
      const query = new URLSearchParams(window.location.search);
      const devParam = String(query.get('dev') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
      const useDev = !initData && Boolean(devParam);
      const stored = localStorage.getItem(TOKEN_KEY);
      if (stored && !useDev) {
        try {
          const data = await api('/api/me', { token: stored });
          if (!cancelled) {
            setToken(stored);
            setMe(data);
          }
          return;
        } catch {
          localStorage.removeItem(TOKEN_KEY);
        }
      }

      try {
        const startParam = query.get('start') || tg?.initDataUnsafe?.start_param || undefined;
        let devTelegramId = localStorage.getItem('bingo_dev_id');
        if (useDev) {
          devTelegramId = `dev-${devParam}`;
          localStorage.setItem('bingo_dev_id', devTelegramId);
        } else if (!devTelegramId) {
          devTelegramId = `dev-${Math.random().toString(36).slice(2, 10)}`;
          localStorage.setItem('bingo_dev_id', devTelegramId);
        }
        const result = await api('/api/auth/telegram', {
          method: 'POST',
          body: {
            initData,
            startParam,
            devTelegramId: initData ? undefined : devTelegramId,
            devFirstName: initData ? undefined : useDev ? 'Demo' : 'Dev Player',
          },
        });
        localStorage.setItem(TOKEN_KEY, result.token);
        if (!cancelled) {
          setToken(result.token);
          if (result.user?.isBanned) {
            setAuthError('ይህ መለያ ታግዷል።');
            return;
          }
          setMe(await api('/api/me', { token: result.token }));
        }
      } catch (err) {
        if (!cancelled) setAuthError(err.message || 'መግባት አልተቻለም።');
      }
    }

    authenticate();
    return () => {
      cancelled = true;
    };
  }, []);

  // Ask for the phone number once. Telegram delivers the contact to the bot,
  // which stores it against this player's account.
  useEffect(() => {
    if (!me || me.user?.phone || phoneAsked.current) return;
    if (!tg?.requestContact) return;
    if (localStorage.getItem('bingo_phone_asked') === '1') return;
    phoneAsked.current = true;
    localStorage.setItem('bingo_phone_asked', '1');
    try {
      tg.requestContact((shared) => {
        if (shared) {
          setTimeout(() => refreshMe(), 1800);
        }
      });
    } catch {
      /* older Telegram clients */
    }
  }, [me, refreshMe]);

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    setStreakLoading(true);
    api('/api/streak', { token })
      .then((data) => {
        if (cancelled) return;
        setStreak(data);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setStreakLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    if (!token || fishOpen) return undefined;
    api('/api/game/state', { token })
      .then((state) => {
        setGame(state);
        setYou(state.you || null);
      })
      .catch(() => {});

    const socket = io('/', { auth: { token }, transports: ['websocket', 'polling'] });
    socket.on('state', (state) => {
      setGame(state);
      if (state.you) setYou(state.you);
      else {
        setYou((prev) => (prev && prev.roundId !== state.id ? null : prev));
      }
    });
    socket.on('you', (payload) => setYou(payload));
    socket.on('timer', (patch) => {
      setGame((prev) => (prev && prev.id === patch?.id ? { ...prev, ...patch } : prev));
    });
    socket.on('announcement', (payload) => {
      setMe((prev) => (prev ? { ...prev, announcement: payload } : prev));
    });
    socket.on('balance', () => refreshMe());
    socket.on('deposit_bonus', showDepositBonus);
    socket.on('streak', (payload) => setStreak(payload));
    socket.on('game:started', () => {
      if (viewRef.current !== 'game') return;
      toast('ቁጥሮች እየተጠሩ ነው። መልካም እድል!');
      if (voiceOnRef.current && me?.config?.voiceEnabled !== false) speakPhrase('ጨዋታው ተጀመረ');
    });
    socket.on('game:ended', (payload) => {
      const inGame = viewRef.current === 'game';
      const mine = youRef.current?.playerId;
      if (inGame) {
        if (mine && payload.winnerIds?.includes(mine)) {
          haptic('success');
          // A direct claim already shows this message from its response. This
          // fallback covers wins delivered only by the socket.
          if (Date.now() - claimNoticeAt.current > 8000) {
            toast('🎉 ቢንጎ! በዚህ ዙር አሸንፈዋል!', 'success');
          }
        } else {
          toast('ዙሩ አልቋል። ቀጣዩ ዙር እየተጀመረ ነው…');
        }
        if (
          payload.winnerIds?.length &&
          voiceOnRef.current &&
          me?.config?.voiceEnabled !== false
        ) {
          speakPhrase('ቢንጎ');
        }
      }
      // The server normally sends a balance event first, but refresh here too
      // so a lost socket event cannot leave the wallet showing the old amount.
      refreshMe();
      api('/api/game/state', { token }).then((state) => setYou(state.you || null)).catch(() => {});
    });
    return () => socket.disconnect();
  }, [token, fishOpen, refreshMe, toast, showDepositBonus, me?.config?.voiceEnabled]);

  const navigate = (next) => {
    if (next === 'fish') {
      stopCallAudio();
      stopSound();
    }
    if (next === 'game') setActiveGame('bingo');
    else if (next === 'fish' || next === 'lobby') setActiveGame(null);
    setView(next);
    if (next !== 'game') refreshMe();
    haptic('light');
    if (next !== 'fish') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const exitBingo = () => {
    stopCallAudio();
    stopSound();
    navigate('lobby');
  };

  // The embedded Fish game tells the Mini App when to return to the lobby or
  // when the shared account changed.
  useEffect(() => {
    function onMessage(event) {
      if (event.origin !== window.location.origin) return;
      const data = event.data || {};
      if (data.type === 'fish:exit') {
        stopCallAudio();
        stopSound();
        setActiveGame(null);
        setView('lobby');
        refreshMe();
        haptic('light');
      } else if (data.type === 'fish:balance') {
        refreshMe();
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [refreshMe]);

  const toggleVoice = () => {
    const next = !voiceOn;
    setVoiceOn(next);
    localStorage.setItem('bingo_voice', next ? 'on' : 'off');
    haptic('light');
  };

  async function toggleAutoMark(next) {
    if (!token || autoMarkBusy) return;
    setAutoMarkBusy(true);
    try {
      const result = await api('/api/game/auto-mark', {
        token,
        method: 'POST',
        body: { enabled: Boolean(next) },
      });
      setMe((prev) =>
        prev ? { ...prev, user: { ...prev.user, autoMark: result.autoMark !== false } } : prev,
      );
      if (result.you) setYou(result.you);
      haptic('light');
    } catch (err) {
      toast(err.message || 'Auto Marking መቀየር አልተቻለም።', 'error');
      haptic('error');
    } finally {
      setAutoMarkBusy(false);
    }
  }

  async function markNumber(cardIndex, number) {
    if (!token) return;
    try {
      const result = await api('/api/game/mark', {
        token,
        method: 'POST',
        body: { cardIndex, number },
      });
      if (result.you) setYou(result.you);
      haptic('light');
    } catch (err) {
      toast(err.message || 'ቁጥሩን ምልክት ማድረግ አልተቻለም።', 'error');
      haptic('error');
      throw err;
    }
  }

  const refreshGame = useCallback(async () => {
    if (!token || refreshing) return;
    setRefreshing(true);
    try {
      const state = await api('/api/game/state', { token });
      setGame(state);
      setYou(state.you || null);
      await refreshMe();
      haptic('light');
      toast('ጨዋታው ተመስተካክሏል።');
    } catch (err) {
      toast(err.message || 'ማደስ አልተቻለም።', 'error');
    } finally {
      setRefreshing(false);
    }
  }, [token, refreshing, refreshMe, toast]);

  async function pickCard(slot) {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await api('/api/game/join', {
        token,
        method: 'POST',
        body: { cards: [slot] },
      });
      if (result.you) setYou(result.you);
      if (result.prizePool !== undefined) {
        setGame((prev) => (prev ? { ...prev, prizePool: result.prizePool } : prev));
      }
      if (result.streak) setStreak(result.streak);
      haptic('success');
      await refreshMe();
      return true;
    } catch (err) {
      toast(err.message, 'error');
      haptic('error');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function deselectCard(slot) {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await api('/api/game/deselect', {
        token,
        method: 'POST',
        body: { card: slot },
      });
      setYou(result.you || null);
      if (result.prizePool !== undefined) {
        setGame((prev) => (prev ? { ...prev, prizePool: result.prizePool } : prev));
      }
      haptic('light');
      await refreshMe();
      return true;
    } catch (err) {
      toast(err.message, 'error');
      haptic('error');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function claim() {
    if (busy) return;
    claimNoticeAt.current = Date.now();
    setBusy(true);
    try {
      const result = await api('/api/game/claim', { token, method: 'POST' });
      if (result?.state) {
        setGame(result.state);
        setYou(result.state.you || null);
      }
      if (result?.state?.you?.isWinner) {
        haptic('success');
        toast('🎉 ቢንጎ! በዚህ ዙር አሸንፈዋል!', 'success');
      } else {
        claimNoticeAt.current = 0;
        toast('ሌላ ተጫዋች ቀድሞ ቢንጎ ብሏል። ቀጣዩን ዙር ይጠብቁ።', 'error');
      }
    } catch (err) {
      claimNoticeAt.current = 0;
      toast(err.message, 'error');
      haptic('error');
    } finally {
      setBusy(false);
      api('/api/game/state', { token })
        .then((state) => {
          setGame(state);
          setYou(state.you || null);
        })
        .catch(() => {});
      refreshMe();
    }
  }

  // The prize is already on the bonus balance; this only records that the
  // player watched the wheel animation.
  async function closeStreakWheel() {
    const day = streak?.pending?.day;
    setStreak((prev) => (prev ? { ...prev, pending: null } : prev));
    try {
      const next = await api('/api/streak/reveal', {
        token,
        method: 'POST',
        body: day ? { day } : {},
      });
      if (next) setStreak(next);
    } catch {
      /* The reward is already credited; the next /api/streak call will retry. */
    }
  }

  if (authError) {
    return (
      <div className="center-screen">
        <div className="fatal-card">
          <Logo size={64} />
          <h1>Ethio Bingo</h1>
          <p>{authError}</p>
          <p className="muted small amharic">
            ይህን መተግበሪያ ከቴሌግራም ቦት ይክፈቱ፣ ወይም ለአሳሽ ሙከራ DEV_MODE ያብሩ።
          </p>
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            እንደገና ይሞክሩ
          </button>
        </div>
      </div>
    );
  }

  if (!me) {
    return (
      <div className="center-screen">
        <div className="loader branded-loader">
          <Logo size={84} />
          <strong className="loader-name">ETHIO BINGO</strong>
          <p className="amharic">ኢትዮ ቢንጎ በመጫን ላይ…</p>
          <span className="loader-bar"><span /></span>
        </div>
      </div>
    );
  }

  const showTopBar = view === 'wallet' || view === 'withdraw';
  const bingoInWallet = activeGame === 'bingo' && (view === 'wallet' || view === 'withdraw');
  const backToGame = activeGame === 'bingo';

  return (
    <div className={`player-shell${view === 'fish' ? ' fish-open' : ' with-nav'}`}>
      {showTopBar && (
        <TopBar
          me={me}
          game={game}
          you={you}
          onRefresh={refreshGame}
          refreshing={refreshing}
          view={view}
          onNavigate={navigate}
        />
      )}

      {me.user?.isBanned && (
        <div className="banned-banner amharic">ይህ መለያ ታግዷል። እባክዎ በቴሌግራም ድጋፍን ያግኙ።</div>
      )}

      <main className={`player-main${view === 'lobby' ? ' lobby-main' : ''}${view === 'fish' ? ' fish-main' : ''}`}>
        {showTopBar && (
          <button type="button" className="back-btn amharic" onClick={() => navigate(backToGame ? 'game' : 'lobby')}>
            ← {backToGame ? 'ወደ ቢንጎ' : 'ወደ መነሻ'}
          </button>
        )}
        {view === 'lobby' && <LobbyScreen me={me} onOpen={navigate} />}
        {view === 'game' && (
          <GameScreen
            game={game}
            you={you}
            me={me}
            stake={me.config?.stake}
            onPick={pickCard}
            onDeselect={deselectCard}
            onClaim={claim}
            busy={busy}
            voiceOn={voiceOn}
            onToggleVoice={toggleVoice}
            voiceAvailable={me?.config?.voiceEnabled !== false}
            maxCards={me?.config?.maxCards || 432}
            onRefresh={refreshGame}
            refreshing={refreshing}
            onMark={markNumber}
            onToggleAutoMark={toggleAutoMark}
            autoMarkBusy={autoMarkBusy}
            streak={streak}
            streakLoading={streakLoading}
            onExit={exitBingo}
          />
        )}
        {view === 'fish' && (
          <div className="fish-stage-wrap">
            <iframe
              className="fish-frame"
              title="Ethio Fish"
              src="/fish/game.html?v=25"
              allow="autoplay; fullscreen; gamepad"
            />
          </div>
        )}
        {view === 'wallet' && (
          <WalletScreen
            me={me}
            token={token}
            refreshMe={refreshMe}
            onDepositBonus={showDepositBonus}
          />
        )}
        {view === 'withdraw' && <WithdrawScreen me={me} token={token} refreshMe={refreshMe} />}
      </main>

      {view !== 'fish' && (
        <>
          <StreakWheel streak={streak} sfxOn={voiceOn} onClose={closeStreakWheel} />
          <DepositBonusCelebration bonus={depositBonus} onClose={() => setDepositBonus(null)} />
        </>
      )}

      {view !== 'fish' && (
        <nav className="bottom-nav">
          <button
            type="button"
            className={view === 'lobby' || view === 'game' || bingoInWallet ? 'active' : ''}
            onClick={() => navigate(backToGame ? 'game' : 'lobby')}
          >
            <span>🎮</span>ጨዋታ
          </button>
          <button type="button" className={view === 'wallet' ? 'active' : ''} onClick={() => navigate('wallet')}>
            <span>💳</span>አስገባ
          </button>
          <button type="button" className={view === 'withdraw' ? 'active' : ''} onClick={() => navigate('withdraw')}>
            <span>📤</span>ወጪ
          </button>
          {me.agent && (
            <Link to="/agent" className="nav-link">
              <span>🤝</span>ወኪል
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
