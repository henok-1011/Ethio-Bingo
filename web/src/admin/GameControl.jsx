import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { callLabel } from '../bingo.js';
import { etb, seconds } from '../format.js';
import { useToast } from '../components/Toast.jsx';

const CARD_COLUMNS = ['B', 'I', 'N', 'G', 'O'];

function parseNextWinner(value) {
  try {
    return value && value !== 'none' ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function toForm(settings) {
  return {
    stake: Number(settings.stake) / 100,
    registrationBonusEnabled: settings.registrationBonusEnabled !== '0',
    registrationBonus: Number(settings.registrationBonus) / 100,
    depositBonusEnabled: settings.depositBonusEnabled !== '0',
    depositBonusPercent: Number(settings.depositBonusPercent ?? 20),
    botCount: Number(settings.botCount),
    botAuto: settings.botAuto !== '0',
    waitSeconds: Number(settings.waitSeconds),
    callIntervalMs: Number(settings.callIntervalMs),
    roundEndDelayMs: Number(settings.roundEndDelayMs),
    platformFeeRate: Number(settings.platformFeeRate) * 100,
    autoStart: settings.autoStart !== '0',
    voiceEnabled: settings.voiceEnabled !== '0',
    minWithdraw: Number(settings.minWithdraw) / 100,
    maxAutoVerify: Number(settings.maxAutoVerify) / 100,
    agentMinWithdraw: Number(settings.agentMinWithdraw) / 100,
    agentCardCommission: Number(settings.agentCardCommission) / 100,
    alertChatIds: settings.alertChatIds || '',
    depositMaxAgeHours: Number(settings.depositMaxAgeHours) || 24,
    depositPayerCheck: settings.depositPayerCheck !== '0',
    depositRequirePhone: settings.depositRequirePhone === '1',
  };
}

function toPayload(form) {
  return {
    ...form,
    platformFeeRate: Number(form.platformFeeRate) / 100,
  };
}

export default function GameControl({ token }) {
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState(null);
  const [game, setGame] = useState(null);
  const [broadcast, setBroadcast] = useState('');
  const [broadcastImage, setBroadcastImage] = useState('');
  const [broadcastResult, setBroadcastResult] = useState(null);
  const [editingBroadcast, setEditingBroadcast] = useState(false);
  const [videoFile, setVideoFile] = useState(null);
  const [videoCaption, setVideoCaption] = useState('');
  const [videoResult, setVideoResult] = useState(null);
  const [videoUploading, setVideoUploading] = useState(false);
  const videoInputRef = useRef(null);
  const [winnerType, setWinnerType] = useState('none');
  const [winnerUserId, setWinnerUserId] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [users, setUsers] = useState([]);
  const [bonusAmount, setBonusAmount] = useState(50);
  const [bonusAudience, setBonusAudience] = useState('selected');
  const [bonusUserSearch, setBonusUserSearch] = useState('');
  const [bonusUsers, setBonusUsers] = useState([]);
  const [bonusSelected, setBonusSelected] = useState([]);
  const [bonusSending, setBonusSending] = useState(false);
  const [bonusResult, setBonusResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  async function loadSettings() {
    try {
      const data = await api('/api/admin/settings', { token });
      setSettings(data);
      setForm(toForm(data));
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  useEffect(() => {
    loadSettings();
    const loadGame = () =>
      api('/api/admin/game/state', { token })
        .then(setGame)
        .catch(() => {});
    loadGame();
    const interval = setInterval(loadGame, 3000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Pick up a broadcast that is still sending after a page reload.
  useEffect(() => {
    let cancelled = false;
    api('/api/admin/broadcast/status', { token })
      .then((data) => {
        if (!cancelled && data.job) {
          if (data.job.type === 'video') setVideoResult((prev) => prev || data.job);
          else setBroadcastResult((prev) => prev || data.job);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token]);

  // A broadcast runs on the server; poll until it finishes so a long send does
  // not abort the admin request after the 20 second API timeout.
  const broadcastSending = broadcastResult?.sending === true;
  const broadcastJobId = broadcastResult?.id || null;
  useEffect(() => {
    if (!broadcastSending || !broadcastJobId) return undefined;
    const timer = setInterval(async () => {
      try {
        const data = await api('/api/admin/broadcast/status', { token });
        if (data.job && data.job.id === broadcastJobId) {
          setBroadcastResult((prev) => (prev ? { ...prev, ...data.job } : prev));
        }
      } catch {
        // Keep polling; a short network error should not hide the result.
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [broadcastSending, broadcastJobId, token]);

  const videoSending = videoResult?.sending === true;
  const videoJobId = videoResult?.id || null;
  useEffect(() => {
    if (!videoSending || !videoJobId) return undefined;
    const timer = setInterval(async () => {
      try {
        const data = await api('/api/admin/broadcast/status', { token });
        if (data.job && data.job.id === videoJobId) {
          setVideoResult((prev) => (prev ? { ...prev, ...data.job } : prev));
        }
      } catch {
        // Keep polling; a short network error should not hide the result.
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [videoSending, videoJobId, token]);

  // A bot override is a standing selection. Keep the dropdown on "A bot"
  // across reloads and saved settings, and drop back to "No override" when the
  // queue is cleared.
  useEffect(() => {
    const queued = parseNextWinner(settings?.nextWinner);
    setWinnerType((current) => {
      if (queued?.type === 'bot') return 'bot';
      if (current === 'bot') return 'none';
      return current;
    });
  }, [settings?.nextWinner]);

  useEffect(() => {
    if (!userSearch.trim()) {
      setUsers([]);
      return;
    }
    const timer = setTimeout(() => {
      api(`/api/admin/users?search=${encodeURIComponent(userSearch)}&pageSize=20`, { token })
        .then((result) => setUsers(result.rows))
        .catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userSearch, token]);

  useEffect(() => {
    if (bonusAudience !== 'selected' || !bonusUserSearch.trim()) {
      setBonusUsers([]);
      return undefined;
    }
    const timer = setTimeout(() => {
      api(`/api/admin/users?search=${encodeURIComponent(bonusUserSearch)}&pageSize=20`, { token })
        .then((result) =>
          setBonusUsers(result.rows.filter((user) => user.role === 'player' && !user.isBanned)),
        )
        .catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bonusUserSearch, bonusAudience, token]);

  const set = (key) => (event) => {
    const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const setBotAuto = (event) => {
    const botAuto = event.target.checked;
    setForm((prev) => ({
      ...prev,
      botAuto,
      // The field is the auto-mode ceiling and the exact manual count.
      botCount: botAuto ? Math.max(0, Number(prev.botCount) || 0) : prev.botCount,
    }));
  };

  async function saveSettings(event) {
    event.preventDefault();
    setSaving(true);
    try {
      const updated = await api('/api/admin/settings', {
        token,
        method: 'PUT',
        body: toPayload(form),
      });
      setSettings(updated);
      setForm(toForm(updated));
      toast('Settings saved.');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  }

  function toggleBonusUser(user) {
    setBonusSelected((prev) =>
      prev.some((entry) => entry.id === user.id)
        ? prev.filter((entry) => entry.id !== user.id)
        : [...prev, user],
    );
  }

  function clearBonusSelection() {
    setBonusSelected([]);
  }

  async function giveBonus(event) {
    event.preventDefault();
    const amount = Number(bonusAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast('Enter a valid bonus amount.', 'error');
      return;
    }
    if (bonusAudience === 'selected' && !bonusSelected.length) {
      toast('Choose at least one player.', 'error');
      return;
    }
    if (
      bonusAudience === 'all' &&
      !window.confirm(`Give a ${amount} ETB play-only bonus to every active player?`)
    ) {
      return;
    }

    setBonusSending(true);
    setBonusResult(null);
    try {
      const result = await api('/api/admin/bonuses', {
        token,
        method: 'POST',
        body: {
          amount,
          all: bonusAudience === 'all',
          userIds: bonusAudience === 'selected' ? bonusSelected.map((user) => user.id) : undefined,
          reason: 'Manual play bonus',
        },
      });
      setBonusResult(result);
      setBonusSelected([]);
      setBonusUserSearch('');
      setBonusUsers([]);
      toast(`Granted ${etb(result.amount)} ETB to ${result.credited} player(s).`);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBonusSending(false);
    }
  }

  async function applyWinner(event) {
    event.preventDefault();
    try {
      const body = { type: winnerType };
      if (winnerType === 'user') {
        if (!winnerUserId) throw new Error('Choose a player first.');
        body.userId = Number(winnerUserId);
      }
      const result = await api('/api/admin/game/next-winner', { token, method: 'POST', body });
      const where = result.scope === 'next'
        ? 'the next round'
        : result.scope === 'waiting'
          ? 'the current waiting round'
          : 'the current calling round';
      toast(
        !result.nextWinner
          ? 'Winner override cleared.'
          : result.nextWinner.type === 'bot'
            ? 'Bot winner override active: a bot wins every round until you clear it or pick a specific player.'
            : `Winner override set for ${where}: ${result.nextWinner.name || result.nextWinner.type}.`,
      );
      setWinnerType(result.nextWinner?.type || 'none');
      if (result.nextWinner?.type !== 'user') setWinnerUserId('');
      await loadSettings();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function clearWinner() {
    try {
      await api('/api/admin/game/next-winner', { token, method: 'POST', body: { type: 'none' } });
      setWinnerType('none');
      setWinnerUserId('');
      toast('Winner override cleared.');
      await loadSettings();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function startBroadcastEdit() {
    setBroadcast(settings?.announcementText || '');
    setBroadcastImage(settings?.announcementImage || '');
    setEditingBroadcast(true);
    setBroadcastResult(null);
  }

  function cancelBroadcastEdit() {
    setEditingBroadcast(false);
    setBroadcast('');
    setBroadcastImage('');
    setBroadcastResult(null);
  }

  async function deleteBroadcast() {
    if (!window.confirm('Delete the active in-app ad? Telegram messages that were already sent cannot be recalled.')) return;
    try {
      await api('/api/admin/broadcast', { token, method: 'DELETE' });
      setSettings((prev) => prev
        ? { ...prev, announcementText: '', announcementImage: '', announcementAt: '' }
        : prev);
      setEditingBroadcast(false);
      setBroadcast('');
      setBroadcastImage('');
      setBroadcastResult({ deleted: true });
      toast('Active ad deleted.');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function sendBroadcast(event) {
    event.preventDefault();
    const editing = editingBroadcast;
    try {
      const result = await api('/api/admin/broadcast', {
        token,
        method: editing ? 'PUT' : 'POST',
        body: { text: broadcast, imageUrl: broadcastImage || undefined },
      });
      setSettings((prev) => prev
        ? {
            ...prev,
            announcementText: result.announcement?.text || '',
            announcementImage: result.announcement?.imageUrl || '',
            announcementAt: result.announcement?.at || '',
          }
        : prev);
      setBroadcastResult(result);
      setBroadcast('');
      setBroadcastImage('');
      setEditingBroadcast(false);
      if (result.status === 'failed') {
        toast(result.error || 'Broadcast failed.', 'error');
      } else {
        toast(
          editing
            ? 'Active ad updated.'
            : result.simulated
              ? 'Broadcast simulated (no bot token configured).'
              : `Broadcast started for ${result.total} users.`,
        );
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function sendVideoPost(event) {
    event.preventDefault();
    if (!videoFile) {
      toast('Choose a video file.', 'error');
      return;
    }
    if (!videoCaption.trim()) {
      toast('Write the post caption.', 'error');
      return;
    }
    const formData = new FormData();
    formData.append('video', videoFile);
    formData.append('caption', videoCaption.trim());
    setVideoUploading(true);
    setVideoResult(null);
    try {
      const result = await api('/api/admin/broadcast/video', { token, method: 'POST', formData });
      setVideoResult(result);
      setVideoFile(null);
      setVideoCaption('');
      if (videoInputRef.current) videoInputRef.current.value = '';
      if (result.status === 'failed') {
        toast(result.error || 'Video post failed.', 'error');
      } else {
        toast(
          result.simulated
            ? 'Video post simulated (no bot token configured).'
            : `Video post started for ${result.total} users.`,
        );
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setVideoUploading(false);
    }
  }

  async function startNow() {
    try {
      await api('/api/admin/game/start', { token, method: 'POST' });
      toast('Round started.');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  if (!form) return <div className="panel">Loading settings…</div>;

  const queuedOverride = parseNextWinner(settings?.nextWinner);
  const liveOverride = game?.forcedWinner || null;
  const override = liveOverride || queuedOverride;

  const calledSet = new Set(game?.calledNumbers || []);
  const upcoming = game?.upcomingNumbers || [];
  const upcomingPreview = upcoming.slice(0, 12);
  const upcomingSet = new Set(upcomingPreview);

  return (
    <div className="game-control">
      <section className="panel">
        <div className="section-title">
          <h3>Live round</h3>
          <div className="head-actions">
            <button type="button" className="btn ghost small" onClick={startNow}>
              Start round now
            </button>
          </div>
        </div>
        {game ? (
          <>
            <div className="mini-grid">
              <div>
                <span className="muted small">Status</span>
                <strong className={`status-dot ${game.status?.toLowerCase()}`}>{game.status}</strong>
              </div>
              <div>
                <span className="muted small">Round</span>
                <strong>#{game.id}</strong>
              </div>
              <div>
                <span className="muted small">Players</span>
                <strong>
                  {game.cardsCount ?? game.playersCount} cards · {game.realCount} real
                </strong>
              </div>
              <div>
                <span className="muted small">Numbers called</span>
                <strong>{game.calledNumbers?.length || 0} / 75</strong>
              </div>
              <div>
                <span className="muted small">Prize pool</span>
                <strong>{etb(game.prizePool)} ETB</strong>
              </div>
              <div>
                <span className="muted small">Last call</span>
                <strong>{game.lastCalled || '—'}</strong>
              </div>
              <div>
                <span className="muted small">Timer</span>
                <strong>
                  {game.status === 'WAITING'
                    ? `${seconds(game.startsInMs)}s to start`
                    : game.status === 'CALLING'
                      ? `${seconds(game.nextCallInMs)}s to next call`
                      : `${seconds(game.nextRoundInMs)}s to next round`}
                </strong>
              </div>
              <div>
                <span className="muted small">Forced winner</span>
                <strong>
                  {game.forcedWinner
                    ? `${game.forcedWinner.name} (${game.forcedWinner.type})`
                    : 'none — RNG decides'}
                </strong>
              </div>
            </div>
            <div className="real-players">
              {game.realPlayers?.length ? (
                game.realPlayers.map((player) => (
                  <span key={player.id} className={`player-chip ${player.bingo ? 'bingo' : ''}`}>
                    {player.name}
                    {player.bingo ? ' • BINGO' : ''}
                  </span>
                ))
              ) : (
                <span className="muted small">No real players in this round.</span>
              )}
            </div>

            <div className="upcoming-calls">
              <div className="section-title">
                <h4>Upcoming calls</h4>
                <span className="muted small">Admin only · next call first</span>
              </div>
              <div className="upcoming-call-list">
                {upcomingPreview.length ? (
                  upcomingPreview.map((number, index) => (
                    <span key={number} className={`upcoming-call ${index === 0 ? 'next' : ''}`}>
                      {callLabel(number)}
                    </span>
                  ))
                ) : (
                  <span className="muted small">Deck finished</span>
                )}
              </div>
            </div>

            {game.realPlayers?.length ? (
              <div className="admin-player-cards">
                <div className="section-title">
                  <h4>Player cards</h4>
                  <span className="muted small">Called = gold · next calls = blue</span>
                </div>
                {game.realPlayers.map((player) => (
                  <details className="admin-player-card" key={player.id}>
                    <summary>
                      {player.name} · {player.cardCount || 0} card(s)
                      {player.bingo ? ' · BINGO' : ''}
                    </summary>
                    <div className="admin-card-list">
                      {(player.cards || []).map((card, cardIndex) => (
                        <div className="admin-card" key={`${player.id}-${cardIndex}`}>
                          <div className="admin-card-head">
                            {CARD_COLUMNS.map((letter) => (
                              <span key={letter}>{letter}</span>
                            ))}
                          </div>
                          {Array.from({ length: 5 }, (_, row) => (
                            <div className="admin-card-row" key={row}>
                              {CARD_COLUMNS.map((_, col) => {
                                const number = card[col]?.[row];
                                const marked = number === 0 || calledSet.has(number);
                                const coming = number !== 0 && upcomingSet.has(number);
                                return (
                                  <span
                                    key={col}
                                    className={`admin-card-cell ${marked ? 'called' : ''} ${coming ? 'coming' : ''} ${number === 0 ? 'free' : ''}`}
                                  >
                                    {number === 0 ? 'F' : number}
                                  </span>
                                );
                              })}
                            </div>
                          ))}
                          <div className="admin-card-foot">
                            Card #{player.numbers?.[cardIndex] ?? cardIndex + 1}
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <p className="muted">No active round.</p>
        )}
      </section>

      <section className="panel">
        <div className="section-title">
          <h3>Registration bonus</h3>
          <span className="badge gold">Automatic · play-only</span>
        </div>
        <form className="settings-form" onSubmit={saveSettings}>
          <label className="check">
            <input
              type="checkbox"
              checked={form.registrationBonusEnabled}
              onChange={set('registrationBonusEnabled')}
            />
            Give every new player a welcome bonus
          </label>
          <label className="field">
            <span>Bonus per new player (ETB)</span>
            <input
              type="number"
              min="0"
              max="10000"
              step="1"
              value={form.registrationBonus}
              onChange={set('registrationBonus')}
            />
          </label>
          <p className="fine-print">
            Credited once to the new player's play-only bonus balance. It can buy cards but cannot be
            withdrawn. Existing players are not paid retroactively. The new player also receives a
            personalized promo message from the bot. Set the amount to 0 or untick the box to stop new
            bonuses.
          </p>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save registration bonus'}
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="section-title">
          <h3>Deposit bonus</h3>
          <span className="badge gold">Automatic · play-only</span>
        </div>
        <form className="settings-form" onSubmit={saveSettings}>
          <label className="check">
            <input
              type="checkbox"
              checked={form.depositBonusEnabled}
              onChange={set('depositBonusEnabled')}
            />
            Give a bonus on every verified deposit
          </label>
          <label className="field">
            <span>Bonus percentage of the deposit (%)</span>
            <input
              type="number"
              min="0"
              max="100"
              step="1"
              value={form.depositBonusPercent}
              onChange={set('depositBonusPercent')}
            />
          </label>
          <p className="fine-print">
            Example: a 100 ETB deposit gives a {Number(form.depositBonusPercent) || 0} ETB bonus. The bonus is
            credited with the deposit to the player's play-only balance. It can buy cards but cannot be withdrawn.
            Pending or rejected deposits get no bonus. Untick the box or set 0% to stop bonuses.
          </p>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save deposit bonus'}
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="section-title">
          <h3>Give play bonus</h3>
          <span className="badge gold">Play-only</span>
        </div>
        <form className="settings-form" onSubmit={giveBonus}>
          <div className="field-row">
            <label className="field">
              <span>Amount per player (ETB)</span>
              <input
                type="number"
                min="1"
                max="10000"
                step="1"
                value={bonusAmount}
                onChange={(event) => setBonusAmount(event.target.value)}
              />
            </label>
            <label className="field">
              <span>Who gets it?</span>
              <select
                value={bonusAudience}
                onChange={(event) => setBonusAudience(event.target.value)}
              >
                <option value="selected">Specific players</option>
                <option value="all">All players</option>
              </select>
            </label>
          </div>

          {bonusAudience === 'selected' ? (
            <>
              <label className="field">
                <span>Search players</span>
                <input
                  value={bonusUserSearch}
                  onChange={(event) => setBonusUserSearch(event.target.value)}
                  placeholder="Name, username, phone or Telegram ID"
                />
              </label>
              {bonusSelected.length > 0 && (
                <div className="bonus-selected">
                  {bonusSelected.map((user) => (
                    <span className="player-chip" key={user.id}>
                      {user.firstName || user.username || `User ${user.id}`}
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => toggleBonusUser(user)}
                        aria-label={`Remove ${user.firstName || user.username || user.id}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button type="button" className="link-btn" onClick={clearBonusSelection}>
                    Clear
                  </button>
                </div>
              )}
              {bonusUsers.length > 0 && (
                <div className="bonus-user-list">
                  {bonusUsers.map((user) => (
                    <label className="check" key={user.id}>
                      <input
                        type="checkbox"
                        checked={bonusSelected.some((entry) => entry.id === user.id)}
                        onChange={() => toggleBonusUser(user)}
                      />
                      {user.firstName || user.username || `User ${user.id}`} · {etb(user.bonusBalance)} ETB bonus
                    </label>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="notice">
              This credits every non-banned player account once. Each player also receives a
              personalized bot promo.
            </div>
          )}

          <p className="fine-print">
            Play-only: players can use this to buy cards, but it cannot be withdrawn. This adds to any
            play bonus the player already has.
          </p>
          <button
            type="submit"
            className="btn primary"
            disabled={bonusSending || (bonusAudience === 'selected' && !bonusSelected.length)}
          >
            {bonusSending ? 'Giving bonus…' : 'Give bonus'}
          </button>
          {bonusResult && (
            <p className="fine-print">
              Credited {etb(bonusResult.amount)} ETB to {bonusResult.credited} player(s).{' '}
              {bonusResult.message?.status === 'queued'
                ? 'Promo messages are being sent in the background.'
                : bonusResult.message?.status === 'simulated' || bonusResult.message?.simulated
                  ? 'Telegram bot is not configured, so no promo DMs were sent.'
                  : `Promos delivered: ${bonusResult.message?.sent ?? 0} · failed: ${bonusResult.message?.failed ?? 0}`}
            </p>
          )}
        </form>
      </section>

      <div className="two-col">
        <section className="panel">
          <div className="section-title">
            <h3>Game settings</h3>
            <span className="badge gold">Applies to next round</span>
          </div>
          <form className="settings-form" onSubmit={saveSettings}>
            <div className="field-row">
              <label className="field">
                <span>Stake (ETB)</span>
                <input type="number" min="1" value={form.stake} onChange={set('stake')} />
              </label>
              <label className="field">
                <span>{form.botAuto ? 'Max bots for auto mode (0 = no bots)' : 'Exact bot count (manual)'}</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={form.botCount}
                  onChange={set('botCount')}
                />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" checked={form.botAuto} onChange={setBotAuto} />
              Auto-adjust bot count (up to the maximum above)
            </label>
            <p className="fine-print">
              {form.botAuto
                ? 'Auto mode varies the table each round and never goes above the number entered.'
                : 'Manual mode adds exactly the number entered. Real players join in addition to the bots.'}
            </p>
            <div className="field-row">
              <label className="field">
                <span>Waiting time (seconds)</span>
                <input type="number" min="5" value={form.waitSeconds} onChange={set('waitSeconds')} />
              </label>
              <label className="field">
                <span>Call interval (ms)</span>
                <input type="number" min="1000" step="500" value={form.callIntervalMs} onChange={set('callIntervalMs')} />
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <span>Round end delay (ms)</span>
                <input
                  type="number"
                  min="2000"
                  step="1000"
                  value={form.roundEndDelayMs}
                  onChange={set('roundEndDelayMs')}
                />
              </label>
              <label className="field">
                <span>Platform fee (%)</span>
                <input
                  type="number"
                  min="0"
                  max="50"
                  step="1"
                  value={form.platformFeeRate}
                  onChange={set('platformFeeRate')}
                />
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <span>Min player withdrawal (ETB)</span>
                <input type="number" min="1" value={form.minWithdraw} onChange={set('minWithdraw')} />
              </label>
              <label className="field">
                <span>Auto-verify up to (ETB)</span>
                <input type="number" min="1" value={form.maxAutoVerify} onChange={set('maxAutoVerify')} />
              </label>
            </div>
            <div className="field-row">
              <label className="field">
                <span>Receipts older than (hours) go to review</span>
                <input type="number" min="1" max="720" value={form.depositMaxAgeHours} onChange={set('depositMaxAgeHours')} />
              </label>
              <label className="field">
                <span>Admin alerts: Telegram IDs or @usernames (they must have pressed Start in the bot)</span>
                <input
                  type="text"
                  placeholder="123456789, @username"
                  value={form.alertChatIds}
                  onChange={set('alertChatIds')}
                />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" checked={form.depositPayerCheck} onChange={set('depositPayerCheck')} />
              Payer's telebirr number must match the player's registered phone
            </label>
            <label className="check">
              <input type="checkbox" checked={form.depositRequirePhone} onChange={set('depositRequirePhone')} />
              Send deposits from players without a registered phone to review
            </label>
            <label className="check">
              <input type="checkbox" checked={form.autoStart} onChange={set('autoStart')} />
              Auto-start rounds continuously
            </label>
            <label className="check">
              <input type="checkbox" checked={form.voiceEnabled} onChange={set('voiceEnabled')} />
              Voice announcements enabled globally
            </label>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save game settings'}
            </button>
            <p className="fine-print">
              {form.botAuto
                ? 'Table size changes every round. Real cards replace bots one-for-one while players are buying.'
                : 'Manual table size is fixed for the round; buying a card does not remove a bot.'}
            </p>
          </form>
        </section>

        <section className="panel">
          <div className="section-title">
            <h3>Agent commission settings</h3>
          </div>
          <form className="settings-form" onSubmit={saveSettings}>
            <div className="notice">
              Commission: <strong>{etb(Number(form.agentCardCommission) * 100)} ETB</strong> per card, paid only
              on the cash part of a successful card purchase by a referred player. Bonus money pays no commission.
              No deposit, activity, or gameplay commission is paid. Deselecting or refunding a card reverses that
              card&apos;s commission.
            </div>
            <div className="field-row">
              <label className="field">
                <span>Commission per card (ETB)</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.agentCardCommission}
                  onChange={set('agentCardCommission')}
                />
              </label>
              <label className="field">
                <span>Min agent withdrawal (ETB)</span>
                <input type="number" min="1" value={form.agentMinWithdraw} onChange={set('agentMinWithdraw')} />
              </label>
            </div>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save commission settings'}
            </button>
          </form>
        </section>
      </div>

      <div className="two-col">
        <section className="panel">
          <div className="section-title">
            <h3>Next winner override</h3>
            <span className="badge danger">Audited</span>
          </div>
          <p className="muted small">
            The current round and the next round can have different winners. A round that is already prepared cannot
            change its winner, so a new choice waits for the next round. If the round is already calling, the player
            must already hold a card in it. A bot stays selected for every round until you clear it or choose a
            specific player; a specific player wins once. Bots are held back while a human winner is forced. Every
            override is written to the audit log.
          </p>
          <div className="mini-grid">
            <div>
              <span className="muted small">Current round</span>
              <strong>
                {liveOverride
                  ? `${liveOverride.name || 'Random bot'} (${liveOverride.type})`
                  : 'RNG decides'}
              </strong>
            </div>
            <div>
              <span className="muted small">Next round</span>
              <strong>
                {queuedOverride
                  ? `${queuedOverride.name || 'Random bot'} (${queuedOverride.type})`
                  : 'RNG decides'}
              </strong>
            </div>
          </div>
          {liveOverride && queuedOverride && liveOverride.type !== queuedOverride.type && (
            <p className="notice">
              The current round is already prepared. Your next-round choice is saved. Clearing now also
              deletes that choice.
            </p>
          )}
          {override && (
            <div className="current-override">
              <span>Clearing removes the current winner and the next-round choice.</span>
              <button type="button" className="link-btn" onClick={clearWinner}>
                clear
              </button>
            </div>
          )}
          <form className="winner-form" onSubmit={applyWinner}>
            <label className="field">
              <span>Winner type</span>
              <select
                value={winnerType}
                onChange={(event) => {
                  setWinnerType(event.target.value);
                  setWinnerUserId('');
                }}
              >
                <option value="none">No override</option>
                <option value="user">Specific player</option>
                <option value="bot">A bot</option>
              </select>
            </label>
            {winnerType === 'user' && (
              <>
                <label className="field">
                  <span>Find player</span>
                  <input
                    value={userSearch}
                    onChange={(event) => setUserSearch(event.target.value)}
                    placeholder="Telegram ID, username or name"
                  />
                </label>
                <label className="field">
                  <span>Player</span>
                  <select value={winnerUserId} onChange={(event) => setWinnerUserId(event.target.value)}>
                    <option value="">Select a player…</option>
                    {users.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.firstName || user.username} (@{user.username || user.telegramId}) · {etb(user.balance)} ETB
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {winnerType === 'bot' && (
              <div className="notice">
                The bot gets a new Ethiopian name and card number every round, and stays selected until you clear it or
                choose a specific player.
              </div>
            )}
            <button
              type="submit"
              className="btn primary"
              disabled={winnerType === 'none' && !override}
            >
              {winnerType === 'none' ? 'Clear override' : 'Set next winner'}
            </button>
          </form>
        </section>

        <section className="panel">
          <div className="section-title">
            <h3>Broadcast ads</h3>
            <span className="badge">Telegram bot</span>
          </div>
          {settings?.announcementText ? (
            <div className="active-broadcast">
              <div className="active-broadcast-head">
                <strong>Active in-app ad</strong>
                {settings.announcementAt ? (
                  <span>{new Date(settings.announcementAt).toLocaleString()}</span>
                ) : null}
              </div>
              {settings.announcementImage ? (
                <img className="broadcast-preview" src={settings.announcementImage} alt="Active ad preview" />
              ) : null}
              <p>{settings.announcementText}</p>
              <div className="active-broadcast-actions">
                <button type="button" className="btn small" onClick={startBroadcastEdit}>
                  Edit
                </button>
                <button type="button" className="btn small danger" onClick={deleteBroadcast}>
                  Delete
                </button>
              </div>
            </div>
          ) : (
            <p className="fine-print">No active in-app ad.</p>
          )}
          <form onSubmit={sendBroadcast}>
            <textarea
              rows={4}
              value={broadcast}
              onChange={(event) => setBroadcast(event.target.value)}
              placeholder="Write an announcement or promo for all players…"
            />
            <label className="field">
              <span>Image URL (optional)</span>
              <input
                value={broadcastImage}
                onChange={(event) => setBroadcastImage(event.target.value)}
                placeholder="https://i.ibb.co/…/banner.png"
              />
              <small className="fine-print">
                Use a direct image link, or an ImgBB share link like https://ibb.co/… (it is converted to the image
                link).
              </small>
            </label>
            {broadcastImage ? (
              <img className="broadcast-preview" src={broadcastImage} alt="Broadcast preview" />
            ) : null}
            <div className="broadcast-actions">
              <button type="submit" className="btn primary" disabled={!broadcast.trim()}>
                {editingBroadcast ? 'Save changes' : 'Send broadcast'}
              </button>
              {editingBroadcast ? (
                <button type="button" className="btn ghost" onClick={cancelBroadcastEdit}>
                  Cancel
                </button>
              ) : null}
            </div>
            {editingBroadcast ? (
              <p className="fine-print">
                This updates the in-app ad only. Telegram messages already sent are not changed.
              </p>
            ) : null}
            {broadcastResult && (
              <p className="fine-print">
                {broadcastResult.deleted
                  ? 'Active in-app ad deleted. Telegram messages already sent cannot be recalled.'
                  : broadcastResult.edited
                    ? 'Active in-app ad updated. Telegram messages already sent were not changed.'
                    : broadcastResult.sending
                      ? broadcastResult.simulated
                        ? `Simulated Broadcast — ${broadcastResult.total} users would receive it. Set TELEGRAM_BOT_TOKEN to send for real.`
                        : `Sending… ${broadcastResult.sent + broadcastResult.failed} / ${broadcastResult.total} (${broadcastResult.sent} delivered, ${broadcastResult.failed} failed)`
                      : broadcastResult.error
                        ? `Broadcast failed: ${broadcastResult.error}`
                        : broadcastResult.simulated
                          ? `Simulated Broadcast — ${broadcastResult.total} users would receive it. Set TELEGRAM_BOT_TOKEN to send for real.`
                          : `Delivered: ${broadcastResult.sent} · Failed: ${broadcastResult.failed} · Total: ${broadcastResult.total}`}
              </p>
            )}
          </form>
        </section>

        <section className="panel">
          <div className="section-title">
            <h3>Post video to bot</h3>
            <span className="badge">Telegram bot</span>
          </div>
          <p className="fine-print">
            Send one video post to all Telegram bot users. It does not appear as the in-app ad.
          </p>
          <form onSubmit={sendVideoPost}>
            <label className="field">
              <span>Video file (mp4)</span>
              <input
                ref={videoInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/*"
                onChange={(event) => setVideoFile(event.target.files?.[0] || null)}
              />
              <small className="fine-print">Max 49 MB. Telegram accepts videos up to 50 MB.</small>
            </label>
            <label className="field">
              <span>Caption</span>
              <textarea
                rows={5}
                maxLength={1024}
                value={videoCaption}
                onChange={(event) => setVideoCaption(event.target.value)}
                placeholder="Write the post caption…"
              />
              <small className="fine-print">{videoCaption.length} / 1024</small>
            </label>
            <div className="broadcast-actions">
              <button
                type="submit"
                className="btn primary"
                disabled={!videoFile || !videoCaption.trim() || videoUploading || videoSending}
              >
                {videoUploading ? 'Uploading…' : videoSending ? 'Sending…' : 'Send video post'}
              </button>
            </div>
            {videoResult && (
              <p className="fine-print">
                {videoResult.sending
                  ? videoResult.simulated
                    ? `Simulated video post — ${videoResult.total} users would receive it. Set TELEGRAM_BOT_TOKEN to send for real.`
                    : `Sending video… ${videoResult.sent + videoResult.failed} / ${videoResult.total} (${videoResult.sent} delivered, ${videoResult.failed} failed)`
                  : videoResult.error
                    ? `Video post failed: ${videoResult.error}`
                    : videoResult.simulated
                      ? `Simulated video post — ${videoResult.total} users would receive it. Set TELEGRAM_BOT_TOKEN to send for real.`
                      : `Delivered: ${videoResult.sent} · Failed: ${videoResult.failed} · Total: ${videoResult.total}`}
              </p>
            )}
          </form>
        </section>
      </div>
    </div>
  );
}
