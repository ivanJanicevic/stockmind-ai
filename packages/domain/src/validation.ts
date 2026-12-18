// Serbian bank account numbers: BBB-AAAAAAAAAAAAA-KK (bank code, account
// number, control digits), 18 digits in total.

// Accepts `160-5100000000001-23`, `160510000000000123` and the short form with
// leading zeros dropped in the middle part (`205-12345-10`). Returns the
// 18-digit form `BBB-AAAAAAAAAAAAA-KK`, or null if the input isn't an account.
export function normalizeAccount(input: string): string | null {
  const s = input.trim();
  const dashed = /^(\d{3})-(\d{1,13})-(\d{2})$/.exec(s);
  if (dashed) return `${dashed[1]}-${dashed[2]!.padStart(13, '0')}-${dashed[3]}`;
  const plain = /^(\d{3})(\d{13})(\d{2})$/.exec(s);
  if (plain) return `${plain[1]}-${plain[2]}-${plain[3]}`;
  return null;
}

// Control digits = 98 − (first 16 digits × 100 mod 97) (ISO 7064 MOD 97-10).
export function validateAccount(account: string): boolean {
  const normalized = normalizeAccount(account);
  if (!normalized) return false;
  const digits = normalized.replace(/-/g, '');
  const control = 98 - Number((BigInt(digits.slice(0, 16)) * 100n) % 97n);
  return control === Number(digits.slice(16));
}
