import { normalizeArabic as normalizeShared } from './domain';

/** Single canonical Arabic normalization implementation shared by search and import. */
export function normalizeArabic(input: string): string {
  return normalizeShared(input);
}

export function toWesternDigits(input: string): string {
  return normalizeShared(input);
}
