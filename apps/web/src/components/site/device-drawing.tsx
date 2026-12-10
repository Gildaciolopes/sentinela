/**
 * Static exploded drawing of the device (concept, side elevation). Shown instead of the 3D model
 * with reduced motion, no WebGL, data saver or a weak device, and while the 3D model loads.
 * Drawn with theme tokens only; the numbers match the parts list next to it. Server-safe.
 */

const STROKE = {
  stroke: 'currentColor',
  strokeWidth: 1.5,
  vectorEffect: 'non-scaling-stroke',
} as const;
const THIN = {
  stroke: 'currentColor',
  strokeWidth: 1,
  vectorEffect: 'non-scaling-stroke',
} as const;

function Tag({ n, x, y }: { n: number; x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`} aria-hidden="true">
      <circle r="11" fill="var(--background)" {...THIN} />
      <text
        textAnchor="middle"
        dominantBaseline="central"
        fontSize="11"
        fontFamily="var(--font-mono)"
        fill="currentColor"
      >
        {n}
      </text>
    </g>
  );
}

export function DeviceDrawing({ label, className }: { label: string; className?: string }) {
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox="0 0 640 520"
      preserveAspectRatio="xMidYMid meet"
      className={className}
      data-testid="device-fallback"
    >
      {/* Explosion axes */}
      <g
        stroke="currentColor"
        strokeOpacity="0.45"
        strokeDasharray="3 5"
        strokeWidth="1"
        fill="none"
      >
        <path d="M320 112 V176" />
        <path d="M320 200 V282" />
        <path d="M180 312 H112" />
        <path d="M460 312 H508" />
        <path d="M320 354 V388" />
      </g>

      {/* 1 enclosure: lid */}
      <g>
        <rect x="170" y="62" width="300" height="42" rx="9" fill="var(--card)" {...STROKE} />
        <circle cx="440" cy="83" r="5" fill="var(--state-ok)" />
        <circle cx="194" cy="83" r="3.5" fill="currentColor" />
        <path d="M232 83 H292" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <Tag n={1} x={500} y={83} />
      </g>

      {/* 2 board */}
      <g>
        <rect x="190" y="178" width="260" height="14" rx="2" fill="var(--muted)" {...STROKE} />
        <rect x="206" y="160" width="86" height="18" rx="2" fill="var(--card)" {...STROKE} />
        <rect x="306" y="166" width="34" height="12" rx="1.5" fill="currentColor" />
        <rect x="350" y="170" width="24" height="8" rx="1.5" fill="currentColor" />
        <rect x="384" y="166" width="14" height="12" rx="1.5" fill="var(--card)" {...THIN} />
        <rect x="408" y="166" width="14" height="12" rx="1.5" fill="var(--card)" {...THIN} />
        <rect x="428" y="170" width="16" height="8" rx="1.5" fill="var(--state-ok)" />
        <Tag n={2} x={500} y={185} />
      </g>

      {/* 3 probes: two cables with stainless tips, to the left */}
      <g>
        <path d="M180 300 C150 300 130 306 100 318 S 70 340 62 356" fill="none" {...STROKE} />
        <path d="M180 322 C150 322 130 330 106 346 S 90 372 86 392" fill="none" {...STROKE} />
        <rect
          x="52"
          y="352"
          width="12"
          height="34"
          rx="5"
          fill="var(--card)"
          {...STROKE}
          transform="rotate(-14 58 369)"
        />
        <rect
          x="78"
          y="388"
          width="12"
          height="34"
          rx="5"
          fill="var(--card)"
          {...STROKE}
          transform="rotate(-6 84 405)"
        />
        <Tag n={3} x={40} y={318} />
      </g>

      {/* enclosure: tray (stays put) */}
      <g>
        <path
          d="M180 290 H460 a10 10 0 0 1 10 10 V344 a10 10 0 0 1 -10 10 H180 a10 10 0 0 1 -10 -10 V300 a10 10 0 0 1 10 -10 Z"
          fill="var(--muted)"
          {...STROKE}
        />
        <path d="M196 290 V338 H444 V290" fill="none" strokeOpacity="0.6" {...THIN} />
        <circle cx="170" cy="312" r="6" fill="var(--card)" {...THIN} />
        <circle cx="170" cy="334" r="6" fill="var(--card)" {...THIN} />
      </g>

      {/* 4 door sensor magnet, to the right */}
      <g>
        <rect x="510" y="290" width="62" height="64" rx="7" fill="var(--card)" {...STROKE} />
        <rect x="510" y="312" width="62" height="12" fill="currentColor" fillOpacity="0.85" />
        <Tag n={4} x={602} y={322} />
      </g>

      {/* 5 accelerometer board, below */}
      <g>
        <rect x="236" y="410" width="100" height="10" rx="2" fill="var(--muted)" {...STROKE} />
        <rect x="270" y="400" width="26" height="10" rx="1.5" fill="currentColor" />
        <rect x="244" y="400" width="12" height="10" rx="1.5" fill="var(--card)" {...THIN} />
        <Tag n={5} x={216} y={415} />
      </g>

      {/* 6 microphone capsule, below right */}
      <g>
        <rect x="392" y="398" width="76" height="36" rx="6" fill="var(--card)" {...STROKE} />
        <rect
          x="462"
          y="404"
          width="10"
          height="24"
          rx="3"
          fill="currentColor"
          fillOpacity="0.85"
        />
        <rect x="372" y="436" width="64" height="8" rx="2" fill="var(--muted)" {...THIN} />
        <Tag n={6} x={496} y={416} />
      </g>
    </svg>
  );
}
