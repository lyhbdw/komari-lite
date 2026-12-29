export const DEFAULT_BYTE_DECIMALS = { B: 0, KB: 0, MB: 1, GB: 1, TB: 2 };
export function calculateTrafficAndSpeedStats() { return { totalUp: 0, totalDown: 0, totalBytes: 0, speedUp: 0, speedDown: 0 }; }
export function calculateTrafficAndSpeedFromStatusMap() { return { totalUp: 0, totalDown: 0, totalBytes: 0, speedUp: 0, speedDown: 0 }; }
export function formatBytes(bytes: number) { return `${Number(bytes) || 0} B`; }
export function formatBytesPerSecond(bytes: number) { return `${Number(bytes) || 0} B/s`; }
export function formatBytesPerSecondSplit(bytes: number) { return { value: String(Number(bytes) || 0), unit: "B/s" }; }
export function formatBytesPerSecondWithConfig(bytes: number) { return formatBytesPerSecond(bytes); }
export function formatBytesSplit(bytes: number) { return { value: String(Number(bytes) || 0), unit: "B" }; }
export function formatBytesWithConfig(bytes: number) { return formatBytes(bytes); }
export function stringToBytes() { return 0; }
export async function copyTextToClipboard() { return true; }
export type ThemeMode = "auto" | "light" | "dark";
export function getStoredThemeMode(): ThemeMode { return "light"; }
export function getResolvedTheme(mode: ThemeMode): "light" | "dark" { return mode === "dark" ? "dark" : "light"; }
export function getNextThemeMode(mode: ThemeMode): ThemeMode { return mode === "auto" ? "light" : mode === "light" ? "dark" : "auto"; }
export function isValidThemeMode(value: unknown): value is ThemeMode { return value === "auto" || value === "light" || value === "dark"; }
