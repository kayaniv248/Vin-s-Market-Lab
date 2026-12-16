interface SparklineProps {
  values: number[];
  prev?: number;
  width?: number;
  height?: number;
  positive?: boolean;
}

export function Sparkline({ values, prev, width = 88, height = 28, positive }: SparklineProps) {
  if (!values || values.length < 2) {
    return <div style={{ width, height }} className="flex items-center justify-center text-[11px] text-[#8a93a6]">—</div>;
  }
  const all = prev ? [...values, prev] : values;
  const min = Math.min(...all);
  const max = Math.max(...all);
  const span = max - min || 1;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;

  const points = values
    .map((v, i) => {
      const x = pad + (i / (values.length - 1)) * innerW;
      const y = pad + (1 - (v - min) / span) * innerH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const isUp = positive ?? values[values.length - 1] >= (prev ?? values[0]);
  const stroke = isUp ? '#22a05a' : '#dc3f54';
  const refY = prev !== undefined ? pad + (1 - (prev - min) / span) * innerH : null;

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="overflow-visible shrink-0" aria-hidden="true">
      {refY !== null && (
        <line
          x1={pad}
          y1={refY}
          x2={width - pad}
          y2={refY}
          stroke="#cbd2dd"
          strokeDasharray="2 2"
          strokeWidth="1"
        />
      )}
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth="1.6"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={points}
      />
    </svg>
  );
}
