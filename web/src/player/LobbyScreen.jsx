import React, { useEffect, useRef, useState } from 'react';
import { etb } from '../format.js';
import Logo from '../components/Logo.jsx';
import bingoArt from '../assets/bingo-arcade.svg';
import fishArt from '../assets/fish-arcade.jpg';

export default function LobbyScreen({ me, onOpen }) {
  const user = me?.user || {};
  const announcement = me?.announcement;
  const adBodyRef = useRef(null);
  const [adOverflow, setAdOverflow] = useState(false);
  const [adAtEnd, setAdAtEnd] = useState(true);

  useEffect(() => {
    const el = adBodyRef.current;
    if (!el) return undefined;
    const update = () => {
      const overflow = el.scrollHeight > el.clientHeight + 2;
      setAdOverflow(overflow);
      setAdAtEnd(!overflow || el.scrollTop + el.clientHeight >= el.scrollHeight - 4);
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    observer?.observe(el);
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [announcement?.text, announcement?.imageUrl]);

  return (
    <div className="lobby-screen">
      <header className="lobby-head">
        <div className="brand-lockup">
          <Logo size={44} />
          <div>
            <strong className="brand-title">Ethio Bingo</strong>
            <span className="brand-sub">የጨዋታ መነሻ</span>
          </div>
        </div>
        <div className="lobby-hello">
          <span>ሰላም{user.firstName ? `, ${user.firstName}` : ''} 👋</span>
        </div>
      </header>

      <section className="lobby-wallet" aria-label="የሂሳብ ማጠቃለያ">
        <div className="lobby-balance">
          <span>ቀሪ ሂሳብ</span>
          <strong>
            {etb(user.balance)} <small>ETB</small>
          </strong>
        </div>
        {Number(user.bonusBalance) > 0 && (
          <div className="lobby-bonus">
            ቦናስ {etb(user.bonusBalance)} ETB <span>· ለጨዋታ ብቻ</span>
          </div>
        )}
      </section>

      <section className="game-picker" aria-label="ጨዋታዎች">
        <button type="button" className="game-card bingo" onClick={() => onOpen('game')}>
          <img className="game-card-art" src={bingoArt} alt="" />
          <span className="game-card-shade" aria-hidden="true" />
          <span className="game-card-copy">
            <strong>Bingo</strong>
            <span className="game-card-desc">ካርድ ግዛ · ቁጥር አስምር · አሸንፍ</span>
            <span className="game-card-go">ይጫወቱ →</span>
          </span>
        </button>

        <button type="button" className="game-card fish" onClick={() => onOpen('fish')}>
          <img className="game-card-art" src={fishArt} alt="" />
          <span className="game-card-shade" aria-hidden="true" />
          <span className="game-card-copy">
            <strong>Fish</strong>
            <span className="game-card-desc">ዓሣ ተኩስ · ትልቅ ሽልማት</span>
            <span className="game-card-go">ይጫወቱ →</span>
          </span>
        </button>
      </section>

      {announcement?.text ? (
        <section className="lobby-ad" aria-label="ማስታወቂያ">
          {announcement.imageUrl ? (
            <div className="lobby-ad-media">
              <img className="lobby-ad-image" src={announcement.imageUrl} alt="" />
            </div>
          ) : null}
          <div className="lobby-ad-body-wrap">
            <div className="lobby-ad-body" ref={adBodyRef}>
              <span className="lobby-ad-tag">ማስታወቂያ</span>
              <p>{announcement.text}</p>
            </div>
            {adOverflow && !adAtEnd ? (
              <div className="lobby-ad-more" aria-hidden="true">
                <span className="lobby-ad-more-pill">▾ ይሸብልሉ</span>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
