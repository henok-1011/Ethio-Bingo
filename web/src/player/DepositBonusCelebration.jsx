import React, { useEffect } from 'react';
import { ArrowRight, Gift, Sparkles } from 'lucide-react';
import { etbShort } from '../format.js';

/**
 * Small celebration after a verified deposit gets its play-only bonus. It only
 * shows details the server already credited; closing it changes nothing.
 */
export default function DepositBonusCelebration({ bonus, onClose }) {
  const show = Number(bonus?.bonus) > 0;

  useEffect(() => {
    if (!show) return undefined;
    const timer = setTimeout(() => onClose?.(), 12000);
    return () => clearTimeout(timer);
  }, [show, bonus?.at, onClose]);

  if (!show) return null;

  const amount = Number(bonus.bonus);
  const percent = Number(bonus.percent) || 0;

  return (
    <div className="bonus-burst-backdrop" role="dialog" aria-modal="true" aria-label="የተቀማጭ ቦናስ">
      <div className="bonus-burst-card">
        <div className="bonus-burst-confetti" aria-hidden="true">
          {Array.from({ length: 16 }, (_, index) => (
            <span key={index} style={{ '--i': index }} />
          ))}
        </div>

        <div className="bonus-burst-icon" aria-hidden="true">
          <Gift size={38} strokeWidth={2.1} />
          <Sparkles className="bonus-burst-spark" size={17} strokeWidth={2.3} />
        </div>

        <p className="bonus-burst-kicker">ተጨማሪ ቦናስ!</p>
        <strong className="bonus-burst-amount">
          +{etbShort(amount)} <small>ETB</small>
        </strong>
        <p className="bonus-burst-line">
          {percent}% የተቀማጭ ቦናስ · {percent}% deposit bonus
        </p>
        <p className="bonus-burst-note">
          ለጨዋታ ብቻ · ከሂሳብ ማውጣት አይቻልም።
          <br />
          Play-only bonus. It buys cards, but cannot be withdrawn.
        </p>

        <button type="button" className="bonus-burst-btn" onClick={onClose}>
          ጨዋታውን ቀጥል
          <ArrowRight size={16} strokeWidth={2.4} />
        </button>
      </div>
    </div>
  );
}
