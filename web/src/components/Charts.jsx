import React, { useState } from 'react';

const COLORS = ['#f5c542', '#4ade80', '#60a5fa', '#f472b6', '#fb923c', '#a78bfa'];

function niceMax(value) {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  return Math.ceil(value / power) * power;
}

const formatExact = (value) =>
  (Number(value) || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 });

export function LineChart({ data, series, height = 190, unit = 'ETB' }) {
  const [active, setActive] = useState(null);
  const width = 640;
  const pad = 34;
  const max = niceMax(Math.max(1, ...data.flatMap((row) => series.map((s) => Number(row[s.key]) || 0))));
  const innerW = width - pad * 2;
  const innerH = height - pad * 1.6;
  const stepX = data.length > 1 ? innerW / (data.length - 1) : innerW;

  const point = (row, index, key) => {
    const x = pad + index * stepX;
    const y = height - pad + 8 - ((Number(row[key]) || 0) / max) * innerH;
    return [x, y];
  };

  const activeRow = active === null ? null : data[active];
  const activeX = active === null ? 0 : pad + active * stepX;
  // Keep the card inside the chart: flip it to the left of the point on the right half.
  const cardLeft = `${(activeX / width) * 100}%`;
  const flip = activeX > width / 2;

  return (
    <div className="chart-wrap">
      <div className="chart-stage" onMouseLeave={() => setActive(null)}>
        <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img">
          {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
            const y = height - pad + 8 - tick * innerH;
            return (
              <g key={tick}>
                <line x1={pad} x2={width - pad} y1={y} y2={y} stroke="rgba(255,255,255,0.08)" />
                <text x={4} y={y + 3} className="chart-axis">
                  {Math.round(max * tick)}
                </text>
              </g>
            );
          })}
          {activeRow && (
            <line
              x1={activeX}
              x2={activeX}
              y1={height - pad + 8 - innerH}
              y2={height - pad + 8}
              stroke="rgba(255,255,255,0.25)"
              strokeDasharray="3 3"
            />
          )}
          {series.map((s, si) => {
            const points = data.map((row, i) => point(row, i, s.key));
            const path = points.map(([x, y]) => `${x},${y}`).join(' ');
            const color = s.color || COLORS[si];
            return (
              <g key={s.key}>
                <polyline
                  points={path}
                  fill="none"
                  stroke={color}
                  strokeWidth="2.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {points.map(([x, y], i) => (
                  <circle
                    key={i}
                    cx={x}
                    cy={y}
                    r={i === active ? 5 : 2.5}
                    fill={color}
                    stroke={i === active ? '#0a1020' : 'none'}
                    strokeWidth="2"
                  />
                ))}
              </g>
            );
          })}
          {data.map((row, i) => {
            if (i % Math.ceil(data.length / 7) !== 0) return null;
            return (
              <text key={row.day} x={pad + i * stepX} y={height - 6} textAnchor="middle" className="chart-axis">
                {row.day?.slice(5)}
              </text>
            );
          })}
          {/* Invisible hit areas, one per day, so hovering (or tapping) anywhere in the column works. */}
          {data.map((row, i) => (
            <rect
              key={`hit-${row.day ?? i}`}
              x={pad + i * stepX - stepX / 2}
              y={0}
              width={stepX}
              height={height}
              fill="transparent"
              onMouseEnter={() => setActive(i)}
              onClick={() => setActive(i)}
            />
          ))}
        </svg>
        {activeRow && (
          <div className={`chart-tip${flip ? ' flip' : ''}`} style={{ left: cardLeft }}>
            <div className="chart-tip-day">{activeRow.day}</div>
            {series.map((s, si) => (
              <div key={s.key} className="chart-tip-row">
                <i style={{ background: s.color || COLORS[si] }} />
                <span>{s.label}</span>
                <strong>
                  {formatExact(activeRow[s.key])} {unit}
                </strong>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="chart-legend">
        {series.map((s, i) => (
          <span key={s.key}>
            <i style={{ background: s.color || COLORS[i] }} /> {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

export function BarChart({ data, valueKey, color = '#f5c542', height = 180 }) {
  const width = 640;
  const pad = 32;
  const max = niceMax(Math.max(1, ...data.map((row) => Number(row[valueKey]) || 0)));
  const innerW = width - pad * 2;
  const innerH = height - pad * 1.5;
  const barW = Math.max(4, (innerW / data.length) * 0.55);

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${width} ${height}`} className="chart" role="img">
        {[0, 0.5, 1].map((tick) => {
          const y = height - pad + 6 - tick * innerH;
          return (
            <g key={tick}>
              <line x1={pad} x2={width - pad} y1={y} y2={y} stroke="rgba(255,255,255,0.08)" />
              <text x={4} y={y + 3} className="chart-axis">
                {Math.round(max * tick)}
              </text>
            </g>
          );
        })}
        {data.map((row, i) => {
          const value = Number(row[valueKey]) || 0;
          const h = (value / max) * innerH;
          const x = pad + (i + 0.5) * (innerW / data.length) - barW / 2;
          return (
            <g key={row.day}>
              <rect x={x} y={height - pad + 6 - h} width={barW} height={h} rx="3" fill={color} opacity="0.85" />
              {i % Math.ceil(data.length / 7) === 0 && (
                <text x={x + barW / 2} y={height - 6} textAnchor="middle" className="chart-axis">
                  {row.day?.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function PieChart({ data, size = 190 }) {
  const total = data.reduce((sum, d) => sum + (Number(d.value) || 0), 0) || 1;
  const radius = size / 2 - 18;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const center = size / 2;

  return (
    <div className="pie-wrap">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img">
        <circle cx={center} cy={center} r={radius} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="26" />
        {data.map((d, i) => {
          const value = Number(d.value) || 0;
          const length = (value / total) * circumference;
          const dash = `${length} ${circumference - length}`;
          const el = (
            <circle
              key={d.label}
              cx={center}
              cy={center}
              r={radius}
              fill="none"
              stroke={COLORS[i % COLORS.length]}
              strokeWidth="26"
              strokeDasharray={dash}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${center} ${center})`}
            />
          );
          offset += length;
          return el;
        })}
        <text x={center} y={center - 2} textAnchor="middle" className="pie-total">
          {total >= 1000 ? `${(total / 1000).toFixed(1)}k` : Math.round(total)}
        </text>
        <text x={center} y={center + 16} textAnchor="middle" className="chart-axis">
          ETB
        </text>
      </svg>
      <div className="pie-legend">
        {data.map((d, i) => (
          <div key={d.label}>
            <i style={{ background: COLORS[i % COLORS.length] }} />
            <span>{d.label}</span>
            <strong>{Math.round(d.value).toLocaleString()} ETB</strong>
          </div>
        ))}
      </div>
    </div>
  );
}
