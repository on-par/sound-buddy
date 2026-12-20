export function amplitudeToDbfs(amplitude: number): number {
  if (amplitude <= 0) return -Infinity;
  return 20 * Math.log10(amplitude);
}

export function peakMinusRmsDb(peakDbfs: number, rmsDbfs: number): number {
  return peakDbfs - rmsDbfs;
}
