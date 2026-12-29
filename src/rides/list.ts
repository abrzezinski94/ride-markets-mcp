import { Connection, PublicKey } from "@solana/web3.js";
import * as gov from "@realms-today/sowell-governance";
import bs58 from "bs58";
import { GOV_PROGRAM_ID } from "../constants.js";
import { betView } from "./bet.js";

const BET_ACCOUNT_TYPE_B58 = bs58.encode(Uint8Array.of(gov.GovernanceAccountType.Bet));
/** Bet layout: account type (1), proposal (32), governance (32), creator. */
const BET_CREATOR_OFFSET = 65;

/** Rides a wallet made, read from chain: Ride vaults first, open before finished, newest first. */
export async function myRides(conn: Connection, wallet: PublicKey, limit = 20) {
  const accounts = await conn.getProgramAccounts(GOV_PROGRAM_ID, {
    filters: [{ memcmp: { offset: 0, bytes: BET_ACCOUNT_TYPE_B58 } }, { memcmp: { offset: BET_CREATOR_OFFSET, bytes: wallet.toBase58() } }],
  });
  const rows = [];
  for (const acc of accounts) {
    let bet: gov.BetAccount;
    try {
      bet = gov.decodeBet(acc.account.data);
    } catch {
      continue; // not a bet this SDK can read
    }
    rows.push({ proposalPk: bet.proposal.toBase58(), ...betView(bet), resolvedAt: bet.resolvedAt !== null ? Number(bet.resolvedAt) : null });
  }
  rows.sort(
    (x, y) => Number(!x.rideVault) - Number(!y.rideVault) || Number(x.finished) - Number(y.finished) || (y.resolvedAt ?? 0) - (x.resolvedAt ?? 0),
  );
  return {
    count: rows.length,
    note: "rideVault false = a bet on a vault that is not a known Ride vault (another project on the same program).",
    rides: rows.slice(0, limit),
  };
}
