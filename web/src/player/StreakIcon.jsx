import React from 'react';
import {
  Crown,
  Droplet,
  Flame,
  Gem,
  Hexagon,
  Leaf,
  Medal,
  Shield,
  Sparkles,
  Trophy,
} from 'lucide-react';

// One distinct icon per tier, in ladder order. Colours come from the tier
// definition on the server, so the icon and the wheel always match.
const TIER_ICONS = [Shield, Medal, Trophy, Gem, Hexagon, Leaf, Flame, Droplet, Sparkles, Crown];

export function TierIcon({ index = 0, size = 18, strokeWidth = 2.1, ...rest }) {
  const Icon = TIER_ICONS[Math.max(0, Math.min(TIER_ICONS.length - 1, Number(index) || 0))] || Shield;
  return <Icon size={size} strokeWidth={strokeWidth} aria-hidden="true" {...rest} />;
}

export default TierIcon;
