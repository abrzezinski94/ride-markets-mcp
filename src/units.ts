/** USDC has 6 decimals. */
export const USDC_ATOMS_PER_USD = 1_000_000;

/** USDC atoms as dollars. */
export function usd(atoms: string | bigint | number): number;
export function usd(atoms: string | bigint | number | undefined): number | undefined;
export function usd(atoms: string | bigint | number | undefined): number | undefined {
  return atoms === undefined ? undefined : Number(atoms) / USDC_ATOMS_PER_USD;
}

/** Dollars as USDC atoms, rounded to the nearest atom. */
export function atoms(usdAmount: number): bigint {
  return BigInt(Math.round(usdAmount * USDC_ATOMS_PER_USD));
}
