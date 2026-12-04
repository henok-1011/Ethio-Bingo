import React, { useState } from 'react';
import { Check, ChevronDown, ChevronUp, Gift, Lock, PackageOpen, Snowflake } from 'lucide-react';
import TierIcon from './StreakIcon.jsx';

function Skeleton() {
  return (
    <div className="streak-bar streak-bar-skeleton" aria-hidden="true">
      <span className="streak-skel-icon" />
      <span className="streak-skel-lines">
        <span />
        <span />
      </span>
      <span className="streak-skel-chevron" />
    </div>
  );
}

/**
 * Compact streak ribbon that sits just above the game board: current tier,
 * the seven-day loading state, freezes, and a dropdown with every tier ahead.
 * Day-seven prizes are deliberately not listed — the ladder is the reward.
 */
export default function StreakBar({ streak, loading }) {
  const [open, setOpen] = useState(false);

  if (loading && !streak) return <Skeleton />;
  if (!streak || !streak.enabled) return null;

  const tier = streak.tier || {};
  const dayNumber = Math.max(0, Math.min(7, Number(streak.dayNumber) || 0));
  const pending = Boolean(streak.pending);
  const nextTier = (streak.tiers || []).find((entry) => entry.index === tier.index + 1) || null;
  const daysLeft = Math.max(0, 7 - dayNumber);

  return (
    <section
      className={`streak-bar ${open ? 'is-open' : ''} ${pending ? 'has-pending' : ''}`}
      style={{ '--tier-color': tier.color || '#c07a3e', '--tier-accent': tier.accent || '#7c4a20' }}
      aria-label="የተከታታይ ቀናት ሁኔታ"
    >
      <div className="streak-bar-row">
        <span className="streak-tier-badge">
          <TierIcon index={tier.index} size={19} />
        </span>

        <div className="streak-bar-copy">
          <div className="streak-bar-line">
            <strong className="streak-tier-name">{tier.name || 'Bronze'}</strong>
            <span className={`streak-day-pill ${streak.playedToday ? 'done' : ''}`}>
              {streak.playedToday ? `ቀን ${dayNumber}/7` : dayNumber ? `ቀን ${dayNumber}/7` : 'ቀን 0/7'}
            </span>
            {streak.freezes > 0 ? (
              <span className="streak-freeze" title="የመተው መከላከያ">
                <Snowflake size={11} strokeWidth={2.4} />
                {streak.freezes}
              </span>
            ) : null}
          </div>
          <div className="streak-dots" aria-hidden="true">
            {Array.from({ length: 7 }, (_, index) => (
              <span
                key={index}
                className={`streak-dot ${index < dayNumber ? 'filled' : ''} ${
                  index === dayNumber - 1 && streak.playedToday ? 'today' : ''
                }`}
              />
            ))}
          </div>
        </div>

        <div className="streak-bar-side">
          <span className={`streak-chest ${pending ? 'pending' : ''} ${streak.playedToday ? 'opened' : ''}`}>
            {pending ? (
              <Gift size={18} strokeWidth={2.1} />
            ) : streak.playedToday ? (
              <PackageOpen size={18} strokeWidth={2.1} />
            ) : (
              <Gift size={18} strokeWidth={2.1} />
            )}
            {pending ? <i className="streak-chest-dot" /> : null}
          </span>
          <button
            type="button"
            className="streak-toggle"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-label={open ? 'ደረጃዎችን ዝጋ' : 'ደረጃዎችን አሳይ'}
          >
            {open ? <ChevronUp size={17} /> : <ChevronDown size={17} />}
          </button>
        </div>
      </div>

      {open ? (
        <div className="streak-ladder" role="region" aria-label="የደረጃ ዝርዝር">
          <div className="streak-ladder-head">
            <span>ደረጃዎች</span>
            <span className="muted">
              {nextTier ? `${nextTier.name} ለመድረስ ${daysLeft} ቀን` : 'ከፍተኛው ደረጃ ላይ ነዎት'}
            </span>
          </div>
          <div className="streak-ladder-list">
            {(streak.tiers || []).map((entry) => {
              const current = entry.index === tier.index;
              const earned = entry.index < tier.index;
              return (
                <div
                  key={entry.id}
                  className={`streak-tier-row ${current ? 'current' : ''} ${earned ? 'earned' : ''}`}
                  style={{ '--tier-color': entry.color, '--tier-accent': entry.accent }}
                >
                  <span className="streak-tier-row-icon">
                    <TierIcon index={entry.index} size={15} />
                  </span>
                  <span className="streak-tier-row-name">
                    {entry.name}
                    <small>ሳምንት {entry.week}</small>
                  </span>
                  <span className="streak-tier-row-range">
                    {entry.min}–{entry.max} <small>ETB</small>
                  </span>
                  <span className="streak-tier-row-state">
                    {current ? (
                      <em>አሁን</em>
                    ) : earned ? (
                      <Check size={14} strokeWidth={2.6} />
                    ) : (
                      <Lock size={13} strokeWidth={2.2} />
                    )}
                  </span>
                </div>
              );
            })}
          </div>
          <p className="streak-ladder-foot">በየሳምንቱ 7 ቀን ይጫወቱ፤ ደረጃው ወደላይ ብቻ ያድጋል።</p>
        </div>
      ) : null}
    </section>
  );
}
