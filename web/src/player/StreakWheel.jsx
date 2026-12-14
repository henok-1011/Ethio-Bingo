import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Gift, Sparkles } from 'lucide-react';
import { etbShort } from '../format.js';
import { playSound, preloadStreakSounds, stopSound } from '../sounds.js';
import TierIcon from './StreakIcon.jsx';

const SEGMENT_DEG = 360 / 8;
const SPIN_MS = 4200;

function wheelGradient(segments, color, accent) {
  const stops = segments
    .map((_, index) => {
      const fill = index % 2 === 0 ? color : accent;
      return `${fill} ${index * SEGMENT_DEG}deg ${(index + 1) * SEGMENT_DEG}deg`;
    })
    .join(', ');
  return `conic-gradient(from 0deg, ${stops})`;
}

/**
 * Full-screen wheel reveal for a streak day that has already been paid on the
 * server. The client only animates to the segment the server picked, so a
 * reload or a modified client cannot change the prize.
 */
export default function StreakWheel({ streak, sfxOn = true, onClose }) {
  const pending = streak?.pending || null;
  const [angle, setAngle] = useState(0);
  const [spinning, setSpinning] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const timers = useRef([]);

  const clearTimers = () => {
    timers.current.forEach((timer) => clearTimeout(timer));
    timers.current = [];
  };

  useEffect(() => {
    if (pending) preloadStreakSounds();
    clearTimers();
    setAngle(0);
    setSpinning(false);
    setRevealed(false);
    return () => {
      clearTimers();
      stopSound();
    };
  }, [pending?.id]);

  if (!pending) return null;

  const tierIndex = Number(pending.tierIndex) || 0;
  const segments = Array.isArray(pending.segments) && pending.segments.length ? pending.segments : [];
  const color = pending.tierColor || '#c07a3e';
  const accent = pending.tierAccent || '#0b1a2c';
  const dayNumber = Number(pending.dayNumber) || 1;

  const spin = () => {
    if (spinning || revealed || !segments.length) return;
    const center = Number(pending.segmentIndex) * SEGMENT_DEG + SEGMENT_DEG / 2;
    const jitter = (Math.random() - 0.5) * 26;
    // Five full turns clockwise, then land the winning segment at the pointer.
    setAngle(360 * 5 - center + jitter);
    setSpinning(true);
    playSound('spin', { volume: 0.4, maxMs: SPIN_MS + 200, enabled: sfxOn });

    timers.current.push(
      setTimeout(() => {
        setSpinning(false);
        setRevealed(true);
        playSound('win', { volume: 0.5, enabled: sfxOn });
        if (pending.tierUp) {
          timers.current.push(
            setTimeout(() => playSound('tier', { volume: 0.5, enabled: sfxOn }), 450),
          );
        }
      }, SPIN_MS + 150),
    );
  };

  const close = () => {
    if (!revealed) return;
    stopSound();
    onClose?.();
  };

  return (
    <div className="streak-wheel-backdrop" role="dialog" aria-modal="true" aria-label="ዕለታዊ ጎማ">
      <div
        className={`streak-wheel-sheet tier-${pending.tierName?.toLowerCase() || 'bronze'}`}
        style={{ '--tier-color': color }}
      >
        <header className="streak-wheel-head">
          <span className="streak-wheel-tier">
            <TierIcon index={tierIndex} size={16} />
            {pending.tierName}
          </span>
          <span className="streak-wheel-day">ቀን {dayNumber}/7</span>
        </header>

        <div className="streak-wheel-stage">
          <div className={`streak-wheel-pointer ${spinning ? 'live' : ''}`} aria-hidden="true" />
          <div
            key={pending.id}
            className="streak-wheel-disc"
            style={{
              background: wheelGradient(segments, color, accent),
              transform: `rotate(${angle}deg)`,
            }}
          >
            {segments.map((value, index) => {
              const middle = index * SEGMENT_DEG + SEGMENT_DEG / 2;
              return (
                <span
                  key={`${index}-${value}`}
                  className="streak-wheel-label"
                  style={{
                    transform: `translate(-50%, -50%) rotate(${middle}deg) translateY(calc(-1 * var(--wheel-label-r))) rotate(${-middle}deg)`,
                  }}
                >
                  {value}
                  <small>ETB</small>
                </span>
              );
            })}
          </div>
          <div className="streak-wheel-hub" aria-hidden="true">
            <Gift size={26} strokeWidth={2.1} />
          </div>
        </div>

        {!revealed ? (
          <button type="button" className="streak-spin-btn" onClick={spin} disabled={spinning}>
            {spinning ? 'ይሽከረከራል…' : 'ጎማውን ያሽከርክሩ'}
          </button>
        ) : (
          <div className="streak-result">
            <p className="streak-result-label">የዛሬ ሽልማት</p>
            <strong className="streak-result-prize">
              {etbShort(pending.prize)} <small>ETB</small>
            </strong>
            <p className="streak-result-note">የመጫወቻ ቦናስ · ከሂሳብ አይወጣም</p>

            {pending.tierUp ? (
              <div className="streak-tierup">
                <Sparkles size={16} strokeWidth={2.2} />
                <span>
                  አዲስ ደረጃ፦ <strong>{pending.tierAfter}</strong>
                </span>
                <TierIcon index={Math.min(9, tierIndex + 1)} size={16} />
              </div>
            ) : null}

            <button type="button" className="streak-continue" onClick={close}>
              ጨዋታውን ቀጥል
              <ArrowRight size={16} strokeWidth={2.4} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
