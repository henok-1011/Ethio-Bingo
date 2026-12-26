import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { useToast } from '../components/Toast.jsx';

const ACTIVE_POLL_MS = 8000;
const IDLE_POLL_MS = 20000;

function formatElapsed(connectedAt, nowMs) {
  const secs = Math.max(0, Math.floor((Number(nowMs || Date.now()) - Number(connectedAt || 0)) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function tableLabel(player) {
  if (player.mode === 'code' && player.tableCode) return `Private · ${player.tableCode}`;
  if (player.mode === 'random' && player.tableCode) return `Random · ${player.tableCode}`;
  return 'Solo';
}

// Fish difficulty and live session monitor. Fish players share the main player
// account and wallet, so balance/credit moves happen via the player wallet.
export default function FishManager({ token }) {
  const [rtp, setRtp] = useState(92);
  const [volatility, setVolatility] = useState(100);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState('');
  const [live, setLive] = useState(null);
  const [liveRefreshing, setLiveRefreshing] = useState(false);
  const [liveError, setLiveError] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const toast = useToast();

  const liveTimerRef = useRef(null);
  const liveInFlightRef = useRef(false);
  const autoRefreshRef = useRef(true);
  const mountedRef = useRef(true);

  async function load() {
    try {
      const data = await api('/api/admin/fish/settings', { token });
      setRtp(Math.round(Number(data.rtp) * 100));
      setVolatility(Math.round(Number(data.volatility) * 100));
      setLoaded(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const clearLiveTimer = useCallback(() => {
    if (liveTimerRef.current) {
      clearTimeout(liveTimerRef.current);
      liveTimerRef.current = null;
    }
  }, []);

  const loadLive = useCallback(
    async ({ manual = false } = {}) => {
      if (liveInFlightRef.current) return;
      liveInFlightRef.current = true;
      if (manual) setLiveRefreshing(true);
      clearLiveTimer();
      let nextDelay = IDLE_POLL_MS;
      try {
        const data = await api('/api/admin/fish/live', { token });
        if (!mountedRef.current) return;
        setLive(data);
        setLiveError('');
        nextDelay = Number(data?.onlineCount || 0) > 0 ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      } catch (err) {
        if (!mountedRef.current) return;
        setLiveError(err.message || 'Could not load live players');
      } finally {
        liveInFlightRef.current = false;
        if (mountedRef.current) {
          if (manual) setLiveRefreshing(false);
          if (autoRefreshRef.current && document.visibilityState === 'visible') {
            liveTimerRef.current = setTimeout(() => {
              loadLive();
            }, nextDelay);
          }
        }
      }
    },
    [token, clearLiveTimer],
  );

  function toggleAutoRefresh() {
    setAutoRefresh((prev) => {
      const next = !prev;
      autoRefreshRef.current = next;
      clearLiveTimer();
      if (next && document.visibilityState === 'visible') {
        loadLive();
      }
      return next;
    });
  }

  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => {
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    clearLiveTimer();
    if (!token) return undefined;
    loadLive();
    const onVisibility = () => {
      clearLiveTimer();
      if (autoRefreshRef.current && document.visibilityState === 'visible') {
        loadLive();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearLiveTimer();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [token, loadLive, clearLiveTimer]);

  async function save(kind) {
    setSaving(kind);
    try {
      const body =
        kind === 'rtp'
          ? { rtp: Number(rtp) / 100 }
          : { volatility: Number(volatility) / 100 };
      const data = await api('/api/admin/fish/settings', { token, method: 'PUT', body });
      setRtp(Math.round(Number(data.rtp) * 100));
      setVolatility(Math.round(Number(data.volatility) * 100));
      toast(
        kind === 'rtp'
          ? `Fish win-back set to ${Math.round(Number(data.rtp) * 100)}%`
          : `Fish stability set to ${Number(data.volatility).toFixed(1)}x`,
      );
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setSaving('');
    }
  }

  const onlineCount = Number(live?.onlineCount || 0);
  const totalPoints = Number(live?.totalPoints || 0);
  const tableCount = Number(live?.tableCount || 0);
  const players = Array.isArray(live?.players) ? live.players : [];
  const updatedLabel = live?.updatedAt
    ? new Date(live.updatedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : null;
  const pollSeconds = onlineCount > 0 ? ACTIVE_POLL_MS / 1000 : IDLE_POLL_MS / 1000;

  return (
    <div className="fish-manager">
      <div className="panel">
        <div className="section-title">
          <div className="fish-live-head">
            <h3>Live Fish players</h3>
            <span className={onlineCount > 0 ? 'status-dot completed' : 'badge'}>
              {onlineCount} playing
            </span>
          </div>
          <div className="fish-live-controls">
            {updatedLabel && <span className="muted small">Updated {updatedLabel}</span>}
            <button
              type="button"
              className="btn ghost small"
              onClick={toggleAutoRefresh}
              title="Toggle automatic background refresh while this tab is open"
            >
              {autoRefresh ? `Auto · ${pollSeconds}s` : 'Auto · Paused'}
            </button>
            <button
              type="button"
              className="btn ghost small"
              disabled={liveRefreshing}
              onClick={() => loadLive({ manual: true })}
            >
              {liveRefreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        <p className="fish-note">
          Shows players currently connected to Fish and their in-session points snapshot. Auto-refreshes
          without reloading while this tab is visible (0 database queries).
        </p>

        {liveError && <div className="form-error">{liveError}</div>}

        {!live ? (
          <div className="fish-live-empty muted small">Loading live players…</div>
        ) : players.length === 0 ? (
          <div className="fish-live-empty muted small">
            No players are playing Fish right now.
          </div>
        ) : (
          <>
            <div className="fish-live-summary">
              <span className="badge gold">{totalPoints.toLocaleString()} total pts</span>
              <span className="badge">
                {tableCount} active {tableCount === 1 ? 'table' : 'tables'}
              </span>
            </div>
            <div className="table-wrap">
              <table className="fish-live-table">
                <thead>
                  <tr>
                    <th>Player</th>
                    <th>Points</th>
                    <th>Bet</th>
                    <th>Table</th>
                    <th>Playing for</th>
                  </tr>
                </thead>
                <tbody>
                  {players.map((p) => (
                    <tr key={p.userId}>
                      <td>
                        <strong>{p.name || `Player #${p.userId}`}</strong>
                        {(p.handle || !String(p.name || '').includes(`#${p.userId}`)) && (
                          <div className="muted small">
                            {!String(p.name || '').includes(`#${p.userId}`) ? `#${p.userId}` : ''}
                            {!String(p.name || '').includes(`#${p.userId}`) && p.handle ? ' · ' : ''}
                            {p.handle ? `@${p.handle}` : ''}
                          </div>
                        )}
                      </td>
                      <td>
                        <strong className="fish-live-points">
                          {Number(p.points || 0).toLocaleString()} pts
                        </strong>
                      </td>
                      <td>{Number(p.bet || 1)} pt</td>
                      <td>
                        <span className={p.mode === 'code' ? 'badge gold' : 'badge'}>
                          {tableLabel(p)}
                        </span>
                      </td>
                      <td className="muted small">{formatElapsed(p.connectedAt, live.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {!loaded ? (
        <div className="panel">Loading fish settings…</div>
      ) : (
        <>
          <div className="panel">
            <div className="section-title">
              <h3>Win-back percentage</h3>
              <span className="badge gold">RTP</span>
            </div>
            <p className="fish-note">
              On average, players get back this much of every 100 ETB they bet in Fish. At 92%, about 8 ETB
              stays with the house over many bets. Lower = house wins more. Higher = players win more.
            </p>
            <div className="slider-row">
              <input
                type="range"
                min="10"
                max="120"
                step="1"
                value={rtp}
                onChange={(event) => setRtp(Number(event.target.value))}
                aria-label="Fish win-back percentage"
              />
              <strong className="slider-value">{rtp}%</strong>
              <button
                type="button"
                className="btn primary small"
                disabled={saving === 'rtp'}
                onClick={() => save('rtp')}
              >
                {saving === 'rtp' ? 'Saving…' : 'Save win-back %'}
              </button>
            </div>
            <p className="fish-note small">
              Keep it below 100% for a business that lasts. 92% is the normal setting.
            </p>
          </div>

          <div className="panel">
            <div className="section-title">
              <h3>Stability (win variance)</h3>
              <span className="badge">1.0x balanced</span>
            </div>
            <p className="fish-note">
              Controls how smooth or swingy the wins feel. 1.0x = normal. Lower (0.5x) = smaller, steadier
              swings. Higher (3.0x) = bigger winning and losing streaks. It does not change the long-run
              win-back percentage.
            </p>
            <div className="slider-row">
              <input
                type="range"
                min="50"
                max="300"
                step="5"
                value={volatility}
                onChange={(event) => setVolatility(Number(event.target.value))}
                aria-label="Fish stability"
              />
              <strong className="slider-value">{(volatility / 100).toFixed(1)}x</strong>
              <button
                type="button"
                className="btn primary small"
                disabled={saving === 'volatility'}
                onClick={() => save('volatility')}
              >
                {saving === 'volatility' ? 'Saving…' : 'Save stability'}
              </button>
            </div>
          </div>

          <div className="panel fish-explain">
            <h3>How the house wins and the game stays fun</h3>
            <p className="fish-note">
              Each fish has a prize multiplier. The chance to catch it is the win-back percentage divided by
              that multiplier. A 2x fish is easy to catch. A 300x Golden Fish is rare. Every shot has the
              same average return, so one big win does not break the house.
            </p>
            <p className="fish-note">
              Example: a 100-point shot at a Golden Fish with an 80x–300x prize can pay 8,000–30,000 points.
              At 92% win-back, its catch chance is about 92 / 150 = 0.6% on average. Most shots miss. The
              rare big win keeps players excited, and the long-run average still stays on target.
            </p>
            <p className="fish-note small">
              If the table pays too much for a while, the table adjustment makes fish a little harder to
              catch. If it pays too little, fish get a little easier. Stability sets how strong that
              adjustment is. Fish wins and losses do not pay agent commissions.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
