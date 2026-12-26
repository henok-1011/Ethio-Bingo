import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useToast } from '../components/Toast.jsx';

// Fish difficulty only. Fish players share the main player account and wallet,
// so this screen has no user, balance or redemption management.
export default function FishManager({ token }) {
  const [rtp, setRtp] = useState(92);
  const [volatility, setVolatility] = useState(100);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState('');
  const toast = useToast();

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

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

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

  if (!loaded) {
    return <div className="panel">Loading fish settings…</div>;
  }

  return (
    <div className="fish-manager">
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
    </div>
  );
}
