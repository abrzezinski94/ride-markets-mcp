import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import * as gov from "@realms-today/sowell-governance";
import { IntentStatus } from "@realms-today/sowell-governance/dist/tradeExecutor/index.js";
import type { TxBlob } from "../src/api.js";
import { GOV_PROGRAM_ID, TRADE_EXECUTOR_ID } from "../src/constants.js";
import { GuardError } from "../src/errors.js";
import { VAULTS } from "../src/funds.js";
import { nativeTreasury, verifyOpenTx, type OpenPolicy } from "../src/guard/index.js";
import {
  OUT,
  attacker,
  cb,
  compile,
  cpwtIx,
  execIntentIx,
  intent,
  intentAccountData,
  policy,
  realm,
  setupIx,
  sowellianConfigData,
} from "./guard-builders.js";
import { liveCoSigner, liveExec, liveIntent, liveOutputMint, liveWallet, lookupTable } from "./live-fixture.js";

const WALLET_LAMPORTS = 1_000_000_000;
const WALLET_USDC = 50_000_000n;

function tokenAccount(amount: bigint): Buffer {
  const b = Buffer.alloc(165);
  b.writeBigUInt64LE(amount, 64);
  return b;
}

type Sim = { err: unknown; accounts: ({ lamports: number; data?: [string, string] } | null)[] };
const simOk = (after: { lamports?: number; usdc?: bigint } = {}): Sim => ({
  err: null,
  accounts: [{ lamports: after.lamports ?? WALLET_LAMPORTS - 3_000_000 }, { lamports: 0, data: [tokenAccount(after.usdc ?? WALLET_USDC).toString("base64"), "base64"] }],
});

/** A connection that serves the accounts the guard reads and a scripted simulation. */
function chainConn(o: { realm?: PublicKey; apiAuthority?: PublicKey | null; intent?: { pk: PublicKey; owner: PublicKey; data: Buffer }; sims?: Sim[] } = {}) {
  const configPk = gov.getSowellianConfigAddress(GOV_PROGRAM_ID, o.realm ?? realm);
  const sims = [...(o.sims ?? [simOk()])];
  const simulateTransaction = vi.fn(async () => ({ value: sims.length > 1 ? sims.shift()! : sims[0]! }));
  const conn = {
    getAddressLookupTable: async (key: PublicKey) => ({ value: lookupTable(key) }),
    getAccountInfo: async (pk: PublicKey) => {
      if (pk.equals(configPk) && o.apiAuthority) return { owner: GOV_PROGRAM_ID, data: sowellianConfigData(o.apiAuthority), lamports: 1, executable: false };
      if (o.intent && pk.equals(o.intent.pk)) return { owner: o.intent.owner, data: o.intent.data, lamports: 1, executable: false };
      return null;
    },
    getMultipleAccountsInfo: async () => [{ lamports: WALLET_LAMPORTS }, { data: tokenAccount(WALLET_USDC) }],
    simulateTransaction,
  };
  return { conn: conn as never, simulateTransaction };
}

const blob = (label: string, alreadySignedBy?: string[]): TxBlob => ({ label, txB64: "", needsUserSig: true, alreadySignedBy });

afterEach(() => vi.useRealTimers());

describe("verifyOpenTx: the only co-signer is the vault's api_authority", () => {
  const api = Keypair.generate();
  const execTx = (sign = true) => {
    const tx = compile([...cb(), execIntentIx({ route: [api.publicKey], routeSigner: true })]);
    if (sign) tx.sign([api]);
    return tx;
  };
  const openIntent = { pk: intent, owner: TRADE_EXECUTOR_ID, data: intentAccountData() };
  const signedBy = [api.publicKey.toBase58()];

  it("accepts the vault's own co-signer", async () => {
    const { conn } = chainConn({ apiAuthority: api.publicKey, intent: openIntent });
    await expect(verifyOpenTx(conn, execTx(), blob("executeIntent", signedBy), policy())).resolves.toBeUndefined();
  });
  it.each<[string, PublicKey | null]>([
    ["another api_authority", attacker],
    ["an unset api_authority", PublicKey.default],
    ["no vault config", null],
  ])("refuses the co-signer with %s", async (_name, apiAuthority) => {
    const { conn } = chainConn({ apiAuthority, intent: openIntent });
    const err = await verifyOpenTx(conn, execTx(), blob("executeIntent", signedBy), policy()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GuardError);
    expect((err as Error).message).toMatch(/unexpected signer/);
  });
  it("refuses a co-signer that has not signed", async () => {
    const { conn } = chainConn({ apiAuthority: api.publicKey, intent: openIntent });
    await expect(verifyOpenTx(conn, execTx(false), blob("executeIntent", signedBy), policy())).rejects.toThrow(/has not signed/);
    await expect(verifyOpenTx(conn, execTx(), blob("executeIntent"), policy())).rejects.toThrow(/has not signed/);
  });
  it("accepts the real open's co-signer and refuses any other", async () => {
    const monke = VAULTS.monkedao!;
    const livePolicy: OpenPolicy = {
      wallet: liveWallet,
      realm: new PublicKey(monke.realm),
      governance: new PublicKey(monke.governance),
      maxBondAtoms: 50_000_000n,
      maxTradeAtoms: 1_000_000_000n,
      intentPk: liveIntent,
      outputMint: liveOutputMint,
      maxEvaluationPeriod: 1_209_600,
    };
    const liveIntentAccount = {
      pk: liveIntent,
      owner: TRADE_EXECUTOR_ID,
      data: intentAccountData({ treasury: nativeTreasury(livePolicy.governance), out: liveOutputMint }),
    };
    const tx = VersionedTransaction.deserialize(Buffer.from(liveExec.txB64, "base64"));
    const liveBlob = blob("executeIntent", [liveCoSigner.toBase58()]);
    const good = chainConn({ realm: livePolicy.realm, apiAuthority: liveCoSigner, intent: liveIntentAccount });
    await expect(verifyOpenTx(good.conn, tx, liveBlob, livePolicy)).resolves.toBeUndefined();
    const bad = chainConn({ realm: livePolicy.realm, apiAuthority: attacker, intent: liveIntentAccount });
    await expect(verifyOpenTx(bad.conn, tx, liveBlob, livePolicy)).rejects.toThrow(/unexpected signer/);
  });
});

describe("verifyOpenTx: the intent must be this vault's open trade", () => {
  const execTx = () => compile([...cb(), execIntentIx()]);
  it.each<[string, { owner?: PublicKey; data?: Buffer }, RegExp]>([
    ["not a trade-executor account", { owner: attacker }, /not a trade-executor account/],
    ["unreadable", { data: Buffer.alloc(10) }, /cannot read the intent/],
    ["another treasury", { data: intentAccountData({ treasury: attacker }) }, /not this vault's/],
    ["spends another token", { data: intentAccountData({ input: OUT }) }, /does not spend USDC/],
    ["buys another token", { data: intentAccountData({ out: attacker }) }, /different token/],
    ["no minimum output", { data: intentAccountData({ minOutput: 0n }) }, /no minimum output/],
    ["another swap program", { data: intentAccountData({ swap: attacker }) }, /not Jupiter/],
    ["above the trade cap", { data: intentAccountData({ total: 1_000_000_001n }) }, /above this server's cap/],
    ["not open", { data: intentAccountData({ status: IntentStatus.Completed }) }, /not open/],
  ])("refuses an intent that is %s, before simulating", async (_name, over, re) => {
    const { conn, simulateTransaction } = chainConn({ intent: { pk: intent, owner: over.owner ?? TRADE_EXECUTOR_ID, data: over.data ?? intentAccountData() } });
    await expect(verifyOpenTx(conn, execTx(), blob("executeIntent"), policy())).rejects.toThrow(re);
    expect(simulateTransaction).not.toHaveBeenCalled();
  });
  it("reads a missing intent once more (the node may lag), then refuses", async () => {
    vi.useFakeTimers();
    const { conn, simulateTransaction } = chainConn();
    const refused = expect(verifyOpenTx(conn, execTx(), blob("executeIntent"), policy())).rejects.toThrow(/does not exist yet/);
    await vi.advanceTimersByTimeAsync(2_000);
    await refused;
    expect(simulateTransaction).not.toHaveBeenCalled();
  });
  it("passes an intent that shows up on the second read", async () => {
    vi.useFakeTimers();
    const account = { owner: TRADE_EXECUTOR_ID, data: intentAccountData(), lamports: 1, executable: false };
    const { conn } = chainConn();
    const reads = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(account);
    (conn as { getAccountInfo: unknown }).getAccountInfo = reads;
    const ok = verifyOpenTx(conn, execTx(), blob("executeIntent"), policy());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(ok).resolves.toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(2);
  });
  it("passes an open intent on to the simulation", async () => {
    const { conn, simulateTransaction } = chainConn({ intent: { pk: intent, owner: TRADE_EXECUTOR_ID, data: intentAccountData() } });
    await expect(verifyOpenTx(conn, execTx(), blob("executeIntent"), policy())).resolves.toBeUndefined();
    expect(simulateTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("verifyOpenTx simulates and refuses what the step may not take", () => {
  const setupTx = () => compile([...cb(), setupIx()]);
  const cpwtTx = () => compile([...cb(), cpwtIx()]);
  const bond = 10_000_000n;

  it("passes a setup that only pays rent and fees", async () => {
    const { conn } = chainConn();
    await expect(verifyOpenTx(conn, setupTx(), blob("setup"), policy())).resolves.toBeUndefined();
  });
  it("refuses a setup that takes USDC or too much SOL", async () => {
    await expect(verifyOpenTx(chainConn({ sims: [simOk({ usdc: WALLET_USDC - 1_000_000n })] }).conn, setupTx(), blob("setup"), policy())).rejects.toThrow(/USDC/);
    await expect(verifyOpenTx(chainConn({ sims: [simOk({ lamports: 900_000_000 })] }).conn, setupTx(), blob("setup"), policy())).rejects.toThrow(/SOL/);
  });
  it("lets a cpwt take exactly the bond, and not one atom more", async () => {
    await expect(verifyOpenTx(chainConn({ sims: [simOk({ usdc: WALLET_USDC - bond })] }).conn, cpwtTx(), blob("cpwt"), policy())).resolves.toBeUndefined();
    await expect(verifyOpenTx(chainConn({ sims: [simOk({ usdc: WALLET_USDC - bond - 1n })] }).conn, cpwtTx(), blob("cpwt"), policy())).rejects.toThrow(/USDC/);
  });
  it("counts a token account closed in the simulation as all USDC spent", async () => {
    const closed: Sim = { err: null, accounts: [{ lamports: WALLET_LAMPORTS - 3_000_000 }, null] };
    await expect(verifyOpenTx(chainConn({ sims: [closed] }).conn, cpwtTx(), blob("cpwt"), policy())).rejects.toThrow(/USDC/);
  });
  it("refuses a simulation that does not return the wallet", async () => {
    await expect(verifyOpenTx(chainConn({ sims: [{ err: null, accounts: [] }] }).conn, setupTx(), blob("setup"), policy())).rejects.toThrow(/did not return the wallet/);
  });
  it("retries a failed simulation once, then refuses", async () => {
    vi.useFakeTimers();
    const failed: Sim = { err: "BlockhashNotFound", accounts: [] };
    const retried = chainConn({ sims: [failed, simOk()] });
    const ok = verifyOpenTx(retried.conn, setupTx(), blob("setup"), policy());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(ok).resolves.toBeUndefined();
    expect(retried.simulateTransaction).toHaveBeenCalledTimes(2);

    const broken = chainConn({ sims: [failed] });
    const refused = expect(verifyOpenTx(broken.conn, setupTx(), blob("setup"), policy())).rejects.toThrow(/simulation failed.*Nothing signed/);
    await vi.advanceTimersByTimeAsync(2_000);
    await refused;
    expect(broken.simulateTransaction).toHaveBeenCalledTimes(2);
  });
});
