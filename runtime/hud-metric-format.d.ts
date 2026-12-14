export function compactBarNumber(value: number): string;
export function compactNumber(value: number, significantDigits?: number): string;
export function compactRate(value: number): string;
export function compactDecimal(value: number, fractionDigits?: number): string;
export function compactPercent(ratio: number, significantDigits?: number): string;
export function compactUsd(usd: number): string;
export function durationText(seconds: number, locale?: string): string;
export function formatTurnDurationCompact(seconds: number, locale?: string): string;
