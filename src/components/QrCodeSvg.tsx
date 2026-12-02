import React, { useMemo } from 'react';
import { buildBarcodeBars, buildQrMatrix } from '../lib/qrSvg';

const QR_QUIET_ZONE = 4;

export const QrCodeSvg: React.FC<{
  value: string;
  size?: number;
  className?: string;
  ariaLabel?: string;
}> = ({
  value,
  size = 136,
  className = '',
  ariaLabel = 'رمز الاستجابة السريعة للفاتورة الضريبية ZATCA',
}) => {
  const safeValue = String(value ?? '');
  const safeSize = Number.isFinite(size) && size > 0 ? size : 136;

  const { n, pathD } = useMemo(() => {
    const matrix = buildQrMatrix(safeValue, 25);
    const sizeModules = matrix.length;
    const cmds: string[] = [];
    for (let r = 0; r < sizeModules; r++) {
      const row = matrix[r];
      for (let c = 0; c < sizeModules; c++) {
        if (row[c]) {
          cmds.push(`M${c + QR_QUIET_ZONE} ${r + QR_QUIET_ZONE}h1v1h-1z`);
        }
      }
    }
    return { n: sizeModules, pathD: cmds.join('') };
  }, [safeValue]);

  return (
    <svg
      width={safeSize}
      height={safeSize}
      viewBox={`0 0 ${n + 8} ${n + 8}`}
      shapeRendering="crispEdges"
      className={className}
      role="img"
      aria-label={ariaLabel}
    >
      <rect width={n + 8} height={n + 8} fill="#ffffff" />
      <path d={pathD} fill="#0f172a" />
    </svg>
  );
};

export const BarcodeSvg: React.FC<{ code: string; height?: number; ariaLabel?: string }> = ({
  code,
  height = 46,
  ariaLabel,
}) => {
  const safeCode = String(code ?? '').trim();
  const safeHeight = Number.isFinite(height) && height >= 16 ? height : 46;

  const { darkRects, totalWidth } = useMemo(() => {
    const bars = buildBarcodeBars(safeCode);
    let x = 8;
    const rects: Array<{ x: number; w: number }> = [];
    bars.forEach((w, idx) => {
      const width = w * 2;
      if (idx % 2 === 0) rects.push({ x, w: width });
      x += width;
    });
    return { darkRects: rects, totalWidth: x + 8 };
  }, [safeCode]);

  return (
    <svg
      width="100%"
      height={safeHeight}
      viewBox={`0 0 ${totalWidth} ${safeHeight}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={ariaLabel ?? (safeCode ? `باركود ${safeCode}` : 'باركود')}
    >
      <rect width={totalWidth} height={safeHeight} fill="#ffffff" />
      {darkRects.map((r, i) => (
        <rect key={i} x={r.x} y={4} width={r.w} height={safeHeight - 8} fill="#0f172a" />
      ))}
    </svg>
  );
};
