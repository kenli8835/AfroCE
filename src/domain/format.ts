export function formatFreqHz(freqHz: number): string {
  return Math.round(freqHz).toLocaleString('en-US');
}

export function formatFreqCompact(freqHz: number): string {
  if (freqHz < 1_000_000) {
    return `${(freqHz / 1_000).toFixed(1)} kHz`;
  }
  const mhz = freqHz / 1_000_000;
  return `${mhz >= 10 ? mhz.toFixed(2) : mhz.toFixed(3)} MHz`;
}

export function formatAxisFreq(freqHz: number): string {
  if (freqHz < 1_000_000) {
    const khz = freqHz / 1_000;
    return Number.isInteger(khz) ? `${khz}k` : `${khz.toFixed(0)}k`;
  }
  const mhz = freqHz / 1_000_000;
  if (Math.abs(mhz - Math.round(mhz)) < 1e-4) {
    return `${Math.round(mhz)}M`;
  }
  return `${mhz >= 10 ? mhz.toFixed(1) : mhz.toFixed(2)}M`;
}

export function formatDb(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '—';
}
