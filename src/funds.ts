/**
 * On-chain identity of Ride vaults (realm, governance, bond mint). open_ride signs
 * only a ride whose governance instruction targets the pinned realm and governance
 * of the vault it asked for. A vault newer than this release needs an entry here
 * or in RIDE_EXTRA_VAULTS.
 *
 * The list also keeps vaults that no longer take rides, so my_rides and get_ride
 * can name past rides. Whether a vault takes rides now is up to the Ride API
 * (see list_vaults), not this list.
 */
import { BASE58_ADDRESS_RE, USDC_MINT, VAULT_KEY_RE } from "./constants.js";

export interface VaultIdentity {
  realm: string;
  governance: string;
  bondMint: string;
}

export const VAULTS: Readonly<Record<string, VaultIdentity>> = {
  ablockchaindao: { realm: "331obsxHzk65fNgqQznpfK7pUhKofDgvPRsKwiNAXCsG", governance: "9eFVEAVzvLQ2aHCdyymGnQ1N3dRwixY28x5dDZBxVdTL", bondMint: USDC_MINT },
  alphaszn: { realm: "2uSV4caijjr22bb2DMw4DDhC1nysWx1wL9CFLdr5YFGn", governance: "FTiSQmnqvctmqmP1qgSa6DSUPXdiD8835CE8UiSMFGjZ", bondMint: "H3QuB4onrJVBgWvMU1f4oBuijPuBt57qsiCbR69Zpump" },
  alphasznv2: { realm: "9EdeFQbmGoWDU99L7WaTymJSJ8Zyokad1g8fn79YmcVh", governance: "BmwJ3Pu7ZYKPj8ZfJwQVzkEzvMXtDkyUMjTQEzWY3SnL", bondMint: USDC_MINT },
  baglabs: { realm: "3rqFYunm4E62ubuzDQWqvTXqdjEzQwsyKioCtayZsXA6", governance: "3wdqjfFMzydg7QmDUeG7unZKGj34xmaFfVjUQCe8GVou", bondMint: USDC_MINT },
  bandito: { realm: "EEAQyCvnin1qk96nADKvP9dbmjvRydzqSzekkhFk6xQ", governance: "3CWQ9iwxWn1yftTrEbpMDiUYyjgxg7hubtf1A5zHCiPy", bondMint: "BPid8556dtzzJ577gKJYJBySPAacin6dTuANKNEfRdAo" },
  bigcap: { realm: "GV6szxzKuXzu6GaQe24o2XiNY8d1uQpwzpExxuiX3Ptj", governance: "BwzpRub7PnRXq8j6SfrCdLmSm5RzAQsyhmDGMvRtrbZs", bondMint: USDC_MINT },
  builderszn: { realm: "5bsft5XoPp6ZFwBjMkHjAwno5KFw8Cj751snUj4DfZ5o", governance: "3bwJxCZyXMuBrbAQMhkqC1QE4YPWhqg2UYGGk7vSUt3Q", bondMint: "Vn58LjN8kLJMFnQZ1S1BUeEGtwfcgRYKcoAX3kMBLNK" },
  closingbell: { realm: "B6Fmf1kWhkgCf6yB4UoLpRBxkAt6D662pcarpeyDZF92", governance: "EAsQLmorEm4iadcLPCRauhGk2EjydYfkCRJEJdgJuLLe", bondMint: USDC_MINT },
  cyrene: { realm: "9XXZnauAQ6Ei7tS9EcsrVVYS9Mn1mNKzH5of43zUs7ZM", governance: "HXjYNqX88dqbe9m69Ry2pbFxPiYk6SsBCkW1unAkMuz6", bondMint: "6Tph3SxbAW12BSJdCevVV9Zujh97X69d5MJ4XjwKmray" },
  fairscale: { realm: "8yd5NWty1R58d364Mb4eV7hHeePjv6dm7WRzLy5xTiTr", governance: "37b3Ne63BT9d81qYnoV9JjDdeKqDyUvE3miQsMdwKUHg", bondMint: USDC_MINT },
  feeszn: { realm: "6vqR4ZDAa8ZbARAQrGkDscyNNfiXhcGvb1H5uRDPfJbj", governance: "4crPMqbsoNYNpbHsGChW5aQ7NpfXGuG2D8eXPVgxr9gw", bondMint: "Gz2tf1MQtpMmiH4nnvqN6MtzCNRMFpVXUT4VZNt6pDao" },
  fomcvault: { realm: "JBkfmLArRp164zFX5w2sMKyzM7gX1g4XomEgLqLVXTyR", governance: "AW9354ircwqjmZNzGY6kzwcA4CqxP3ujcz5ydBMLN3hZ", bondMint: "5xD4rmd4Vsw3j35qnC8yQmPbxJ9HSbeiF9VTqoqride" },
  grind: { realm: "4vi7U1ewLuSwB3aiVUKyG1N2MXFEQEtneVL9anKe1P7H", governance: "9Zb6pin2gSvP42jbvTeYRZFou8HpMTx1KfUkfJ5hN57N", bondMint: "9M41gpUQ2RreXEvWDqrsrq19rjD1QKsmDXmey6xtAdAo" },
  hyperilliquid: { realm: "3eJdqwZCk2bwBuA9yvWEvkG2wYRwmamiX7mhT7aG833W", governance: "HYtYQrGPLRGtAuTJj3bBWUop7W6aVSKZHmkjNV9HgFcj", bondMint: "B2jUxihUH3QdmHi4ENnngonfqiGG5UwbWLctGZacBgnR" },
  islandvault: { realm: "Cw38Mjt2XHZsDrAKgTqeUczETdUZRDKVetKGYMA4uwr", governance: "EcWrtUvjsmwgKVXCMwmTJxJaZZ5Uw4MZt4rDM4kcd6pm", bondMint: "Ds52CDgqdWbTWsua1hgT3AuSSy4FNx2Ezge1br3jQ14a" },
  islandvaultv2: { realm: "AmgSDqfD2etYkGmeFavvVGZxMnMRy8nuVDDJra8bkPxh", governance: "95ig2usL5d2v1mSGYNzBo11eztf5e7ycCct4wpJJSt8R", bondMint: USDC_MINT },
  madlads: { realm: "9LSfubjQbC4y4wjRLDqk7mwthp4DaiQQQPV4CcD6KFwE", governance: "CgWfuL4PbDdhSKtvbXE69EBqSYqtyrHhx7jDT1Zv9XWt", bondMint: USDC_MINT },
  memebag: { realm: "4v1rr5ackqARMJRSoZTSkFwZgxzXbU8LDb5SuhLKeiHH", governance: "Fnz2rLrtLLfoZqqpux8tT1d1vvKUCTCv8hDotssdPkNp", bondMint: USDC_MINT },
  monkedao: { realm: "7nocFztHijtdztmEC8qcDLvmxKosiq7NS8u33w4cswYr", governance: "BdATMRmzbKLyCJ9GyS4G4AhYBu4G1pyUWKp4DKNzCw5M", bondMint: USDC_MINT },
  morningbell: { realm: "43Jj9Ww29ekDgUhyXrNzvLqBkqDivZLKhARUirmiXtUV", governance: "zuVdPBwF6EZWxFYdKh9y4MDKqSQupCuGhVAt8g3BUcP", bondMint: USDC_MINT },
  ownershipfund: { realm: "BhGjusbvb2sAraWnJnoWniesDwU74t9YrSj9sShMBFq4", governance: "FiEwWmVnBb2TjZHnhSwMnWeRGGJmmmwq2PUMLtbxKrbt", bondMint: "oWnEDLYA4AEDgEZDBs1XCEgbvycjUZzfFF6S6Xmcxwo" },
  ownershipfundv2: { realm: "GaLX8QyxxzLEWKKtcAs19nEtnKtahPXGrdqHuKTCfCS2", governance: "5u94NJKoqaZht8Yv94KG7oXo1xe9qAXpr5e2KUKstZ9o", bondMint: USDC_MINT },
  quietcap: { realm: "69LKfRVimtbJv5wxH2QwFGMCCfiUE9QTfztoFRbBrWWc", governance: "Ba8woGzQqT6kP1ySDrGSYgALCwewqgbLnggpc5XUdvce", bondMint: USDC_MINT },
  realcashfund: { realm: "6996JUtKzRzMwPg2ghpUxw9t4WfDw6XGSR79DaFn7RGg", governance: "Cx941qmFsP5Y3ZHkwjmLdJuj4CjLFn9sHZhHHCHqtwcr", bondMint: USDC_MINT },
  ridedegen: { realm: "EeLtc5xa78nhNmLvjcDRi9TvstBBgLTc121STqJkMJ7b", governance: "9jVUYxRUyw3HXeU2RvaFmNPp9fao9rMsseq9GfGkmpJf", bondMint: USDC_MINT },
  ridenitro: { realm: "9728gP84EgKP1bQEPkgTe7CKBwupoJHUQSSHVUqNLe5f", governance: "EkcJ2oDydGKKt1MaXU7HaXZALrFJ8uvyCesBJLkwfm2K", bondMint: "5SnBHV2puF28kygLHZF5xVWSdafY3RUvGVdJF5D6To6A" },
  ridepremiere: { realm: "4U4vEvdsrh9fLCBQvaBkUB14QNxU94D21XSkx75rKQ1t", governance: "3nvVuQWTZrLYo9AKYRSdeDvwFTV6yHK4zU5zYcCXAf6r", bondMint: USDC_MINT },
  ridor: { realm: "9ZVrbuGqK9CydsW7cdqQXGPejyLqjmzveM9x9LXCV3By", governance: "ENQeWdjREgaHMgRDVXukrQ1dxFm8nDepPrY3cjgRc1wG", bondMint: "12nord6GuoXXzjuCanmu6RGDgd4LatVbzPBQep5rride" },
  shotgun: { realm: "EU3iecG8ft623hhmoUPKxAc57J5b7W87jpE5E1bBJNfS", governance: "BCZEEKQ167E4t9d3h5ULxCcrdF53MGroVv7PidCPiWRw", bondMint: USDC_MINT },
  solariansvault: { realm: "6xMRVjQN5cPbZCmQjNJKnhFdt1hn7rVgF3Gz8tV9bKkR", governance: "55Ff8dBc4kvA4FjwPxxAkUUVgc4yy9sZ8qfhsuHnKuiX", bondMint: USDC_MINT },
  solmandao: { realm: "7cSLtA7r9ZK2oeG2zCki2ejo55hbMRTvqBNqyEKFPAG1", governance: "42RYLN5Cv7bnjjgpJKgVfzRhjoHRc1BLwTSBtXeuXXSV", bondMint: "8m1VC6QoJ2eooXMrjFj7hS6g56ZEB7M7rVbbYa2CNdao" },
  steakszn: { realm: "GPssuCNy2hKSCEDqegQH56SXKNncMficuLrqobbyceBE", governance: "EuGiikWGVrEfBnctHAZFkyy8tuBHyyGudJbjFHa4fxEc", bondMint: USDC_MINT },
  torrino: { realm: "5WcecXx9QDQPGY4SFsZhgCNAgfueqCD6hsA6SzDf4Lg3", governance: "3MxQm2aqZXT4rCANJdcAcTwegaZcDiRhCB9HeNDdoB12", bondMint: USDC_MINT },
  twoguys: { realm: "BvMhmukzymcAiFGxPEpUUPmAABqKKVaRXkAMdYmr1p1B", governance: "5ee4pDMBUvzpFzs2zuG72j4jRF8437k58FU7McgQtNAs", bondMint: USDC_MINT },
  unicorn: { realm: "3w8aRQ6Tk56m1QZAv4zThbJcAeozb8XhrfSGRcv5qwai", governance: "8EZtDaDHV1GtSDWZtxVnW2AGEgvbN4jzWvNCCq4Sfe2q", bondMint: "iVLbbvimcTpgPJhHByiEGEZyd6dYcnxEsa89s7dEASY" },
  xyzvault: { realm: "7ULkRS5PkBXgxDvXsZywv5Gh3XMBQcLcivoaPtP518cC", governance: "GjFTfRgpWx5jV137qxfTLTH7KKmddCu7GevHzsZduu3u", bondMint: "DL1K4HEdJy9ACFMEchHC6RDRpNM9PRvULJi34mxyzhub" },
  zinc: { realm: "8vJmgtsqj6FZXtFqdfCa5gVzsPBb8tpm79CqripKECys", governance: "4o8zYcHekTurWn7pyGNQ7KGxMTT2TGUWX6hujaaMZKB9", bondMint: "zinc155BS4mSPk8GXQj4R5hkVDQXcW253pTYq5SGyfi" },
};

const EXTRA_VAULT_RE = /^([^=]+)=([^:]+):([^:]+):([^:]+)$/;

/** Extra or overriding vaults from RIDE_EXTRA_VAULTS="key=realm:governance:bondMint,...". */
export function extraVaults(raw = process.env.RIDE_EXTRA_VAULTS): Record<string, VaultIdentity> {
  const out: Record<string, VaultIdentity> = {};
  for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [key, realm, governance, bondMint] = EXTRA_VAULT_RE.exec(part)?.slice(1) ?? [];
    if (!key || !realm || !governance || !bondMint || !VAULT_KEY_RE.test(key) || ![realm, governance, bondMint].every((v) => BASE58_ADDRESS_RE.test(v))) {
      throw new Error(`RIDE_EXTRA_VAULTS entry "${part}" must be key=realm:governance:bondMint`);
    }
    out[key] = { realm, governance, bondMint };
  }
  return out;
}

export function vaultIdentity(key: string): VaultIdentity | undefined {
  const extra = extraVaults();
  if (Object.hasOwn(extra, key)) return extra[key];
  return Object.hasOwn(VAULTS, key) ? VAULTS[key] : undefined;
}

/** The vault a governance belongs to, or null for a bet that is not on a known Ride vault. */
export function vaultByGovernance(governance: string): { key: string; identity: VaultIdentity } | null {
  for (const [key, identity] of Object.entries({ ...VAULTS, ...extraVaults() })) {
    if (identity.governance === governance) return { key, identity };
  }
  return null;
}
