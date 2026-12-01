import type { BadgeOptions, FootprintReport } from './types.js';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function estimateTextWidth(text: string): number {
  // Approximate Verdana 11px width cleanly in pure TypeScript without canvas/DOM
  return Math.max(24, Math.round(text.length * 6.5) + 12);
}

export function generateSvgBadge(
  report: FootprintReport,
  options: BadgeOptions = {}
): string {
  const label = options.label?.trim() || 'mcp footprint';
  const totalTok = report.summary.totalTokens.toLocaleString('en-US');
  const srvCount = report.summary.activeServerCount;
  const value = `${totalTok} tok (${srvCount} srv)`;

  const hasError =
    report.summary.budgetExceeded ||
    report.diagnostics.some((d) => d.severity === 'error');
  const hasWarning = report.diagnostics.some((d) => d.severity === 'warning');

  const color = hasError
    ? '#cf222e'
    : hasWarning || report.summary.totalTokens >= 10000
      ? '#d29922'
      : '#2ea44f';

  const leftWidth = estimateTextWidth(label);
  const rightWidth = estimateTextWidth(value);
  const totalWidth = leftWidth + rightWidth;

  const leftCenter = (leftWidth / 2).toFixed(1);
  const rightCenter = (leftWidth + rightWidth / 2).toFixed(1);
  const safeLabel = escapeXml(label);
  const safeValue = escapeXml(value);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${safeLabel}: ${safeValue}">`,
    `  <title>${safeLabel}: ${safeValue}</title>`,
    `  <linearGradient id="s" x2="0" y2="100%">`,
    `    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>`,
    `    <stop offset="1" stop-opacity=".1"/>`,
    `  </linearGradient>`,
    `  <clipPath id="r">`,
    `    <rect width="${totalWidth}" height="20" rx="3" fill="#fff"/>`,
    `  </clipPath>`,
    `  <g clip-path="url(#r)">`,
    `    <rect width="${leftWidth}" height="20" fill="#555"/>`,
    `    <rect x="${leftWidth}" width="${rightWidth}" height="20" fill="${color}"/>`,
    `    <rect width="${totalWidth}" height="20" fill="url(#s)"/>`,
    `  </g>`,
    `  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">`,
    `    <text aria-hidden="true" x="${leftCenter}" y="15" fill="#010101" fill-opacity=".3">${safeLabel}</text>`,
    `    <text x="${leftCenter}" y="14">${safeLabel}</text>`,
    `    <text aria-hidden="true" x="${rightCenter}" y="15" fill="#010101" fill-opacity=".3">${safeValue}</text>`,
    `    <text x="${rightCenter}" y="14">${safeValue}</text>`,
    `  </g>`,
    `</svg>`,
  ].join('\n');
}
