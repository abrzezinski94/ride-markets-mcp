/** Ride open transactions built with the SDK, plus the accounts the guard reads, for guard tests. */
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as gov from "@realms-today/sowell-governance";
import {
  ACC_INTENT,
  IntentStatus,
  JUPITER_V6_PROGRAM_ID,
  createIntentInstruction,
  executeIntentInstruction,
  getIntentAddress,
  getVaultAuthorityAddress,
} from "@realms-today/sowell-governance/dist/tradeExecutor/index.js";
import { GOV_PROGRAM_ID, USDC_MINT_ID } from "../src/constants.js";
import { checkOpenTx, nativeTreasury, type OpenPolicy } from "../src/guard/index.js";
import { me } from "./helpers.js";

export const attacker = Keypair.generate().publicKey;
export const realm = Keypair.generate().publicKey;
export const governance = Keypair.generate().publicKey;
export const treasury = nativeTreasury(governance);
export const OUT = Keypair.generate().publicKey;
const intentId = 42n;
export const [intent] = getIntentAddress(treasury, intentId);
export const vaultAuthority = getVaultAuthorityAddress(intent)[0];
const blockhash = "11111111111111111111111111111111";

export const policy = (over: Partial<OpenPolicy> = {}): OpenPolicy => ({
  wallet: me.publicKey,
  realm,
  governance,
  maxBondAtoms: 50_000_000n,
  bondAtoms: 10_000_000n,
  maxTradeAtoms: 1_000_000_000n,
  intentPk: intent,
  outputMint: OUT,
  maxEvaluationPeriod: 3600,
  ...over,
});

export function compile(ixs: TransactionInstruction[], payer = me.publicKey): VersionedTransaction {
  return new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
}

/** checkOpenTx on a transaction without lookup tables. */
export const check = (tx: VersionedTransaction, label: string, p = policy()) => checkOpenTx(tx, label, tx.message.staticAccountKeys, p);

export const cb = (limit = 300_000, price = 100_000) => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: limit }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
];

export const setupIx = (o: { realm?: PublicKey; mint?: PublicKey } = {}) =>
  gov.createTokenOwnerRecordInstruction(GOV_PROGRAM_ID, o.realm ?? realm, me.publicKey, o.mint ?? USDC_MINT_ID, me.publicKey);

export function innerIntent(o: { total?: bigint; swap?: PublicKey; treasury?: PublicKey; out?: PublicKey; minOutput?: bigint } = {}) {
  const t = o.treasury ?? treasury;
  return createIntentInstruction({
    payer: t,
    treasury: t,
    inputMint: USDC_MINT_ID,
    outputMint: o.out ?? OUT,
    sourceTokenAccount: getAssociatedTokenAddressSync(USDC_MINT_ID, t, true),
    params: {
      intentId,
      totalInputAmount: o.total ?? 60_000_000n,
      minOutput: o.minOutput ?? 1n,
      maxOutput: 0n,
      expiry: 2_000_000_000n,
      swapProgram: o.swap ?? JUPITER_V6_PROGRAM_ID,
    },
  });
}

type InnerIx = { programId: PublicKey; keys: TransactionInstruction["keys"]; data: Buffer };

export function cpwtIx(
  o: {
    bond?: bigint;
    realm?: PublicKey;
    governance?: PublicKey;
    inner?: InnerIx;
    transactions?: InnerIx[][];
    vote?: boolean;
    period?: number;
    impact?: boolean;
    mint?: PublicKey;
  } = {},
) {
  const g = o.governance ?? governance;
  const r = o.realm ?? realm;
  const mint = o.mint ?? USDC_MINT_ID;
  const toTx = (ixs: InnerIx[]) => ({ holdUpTime: 0, instructions: ixs.map((i) => ({ programId: i.programId, accounts: i.keys, data: i.data })) });
  return gov.createProposalWithTransactionsInstruction({
    programId: GOV_PROGRAM_ID,
    realm: r,
    governance: g,
    proposalOwnerRecord: gov.getTokenOwnerRecordAddress(GOV_PROGRAM_ID, r, mint, me.publicKey),
    governingTokenMint: mint,
    governanceAuthority: me.publicKey,
    payer: me.publicKey,
    name: "Trade",
    descriptionLink: "Proposal Type: TRADE",
    proposalSeed: Keypair.generate().publicKey,
    transactions: (o.transactions ?? [[o.inner ?? innerIntent()]]).map(toTx),
    finalize: true,
    vote: o.vote ?? false,
    sowellianArgs: { evaluationPeriod: o.period ?? 3600, impactEnabled: o.impact ?? false, bondAmount: o.bond ?? 10_000_000n },
    sowellianAccounts: {
      sourceTokenAccount: getAssociatedTokenAddressSync(mint, me.publicKey),
      splTokenProgram: TOKEN_PROGRAM_ID,
      secondaryEnabled: true,
    },
  });
}

export function executeTxIx(o: { extra?: PublicKey[]; governance?: PublicKey } = {}) {
  const inner = innerIntent();
  return gov.executeTransactionInstruction({
    programId: GOV_PROGRAM_ID,
    governance: o.governance ?? governance,
    proposal: Keypair.generate().publicKey,
    proposalTransaction: Keypair.generate().publicKey,
    instructionAccounts: [
      ...inner.keys.map((k) => ({ ...k, isSigner: false })),
      { pubkey: inner.programId, isSigner: false, isWritable: false },
      ...(o.extra ?? []).map((pubkey) => ({ pubkey, isSigner: true, isWritable: true })),
    ],
  });
}

export function execIntentIx(
  o: { route?: PublicKey[]; routeSigner?: boolean; intent?: PublicKey; swap?: PublicKey; out?: PublicKey; treasury?: PublicKey; input?: PublicKey; executor?: PublicKey } = {},
) {
  return executeIntentInstruction({
    executor: o.executor ?? me.publicKey,
    intent: o.intent ?? intent,
    treasury: o.treasury ?? treasury,
    inputMint: o.input ?? USDC_MINT_ID,
    outputMint: o.out ?? OUT,
    treasuryInputAta: getAssociatedTokenAddressSync(USDC_MINT_ID, treasury, true),
    swapProgram: o.swap ?? JUPITER_V6_PROGRAM_ID,
    remainingAccounts: (o.route ?? [Keypair.generate().publicKey]).map((pubkey) => ({ pubkey, isSigner: o.routeSigner ?? false, isWritable: true })),
    swapData: Buffer.from([1, 2, 3]),
  });
}

export const prefund = (to = vaultAuthority, lamports = 6_000_000, from = me.publicKey) =>
  SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports });

export const jupSetupAta = () =>
  createAssociatedTokenAccountIdempotentInstruction(me.publicKey, Keypair.generate().publicKey, vaultAuthority, Keypair.generate().publicKey);

export const lighthouseAssert = () =>
  new TransactionInstruction({
    programId: new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"),
    keys: [{ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false }],
    data: Buffer.from([2, 0]),
  });

/** A trade-executor Intent account (290 bytes), as decodeIntent reads it. */
export function intentAccountData(
  o: { treasury?: PublicKey; input?: PublicKey; out?: PublicKey; total?: bigint; minOutput?: bigint; swap?: PublicKey; status?: IntentStatus } = {},
): Buffer {
  const b = Buffer.alloc(290);
  ACC_INTENT.copy(b, 0);
  (o.treasury ?? treasury).toBuffer().copy(b, 8);
  (o.input ?? USDC_MINT_ID).toBuffer().copy(b, 42);
  (o.out ?? OUT).toBuffer().copy(b, 74);
  b.writeBigUInt64LE(o.total ?? 60_000_000n, 106);
  b.writeBigUInt64LE(o.minOutput ?? 1n, 114);
  (o.swap ?? JUPITER_V6_PROGRAM_ID).toBuffer().copy(b, 257);
  b.writeUInt8(o.status ?? IntentStatus.Open, 289);
  return b;
}

/** A SowellianConfig account (201 bytes) with only the account type and api_authority set. */
export function sowellianConfigData(apiAuthority: PublicKey): Buffer {
  const b = Buffer.alloc(201);
  b.writeUInt8(gov.GovernanceAccountType.SowellianConfig, 0);
  apiAuthority.toBuffer().copy(b, 1 + 4 * 32 + 2 + 1 + 4 + 1);
  return b;
}
