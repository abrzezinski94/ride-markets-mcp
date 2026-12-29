import { describe, expect, it } from "vitest";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  AuthorityType,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { JUPITER_V6_PROGRAM_ID } from "@realms-today/sowell-governance/dist/tradeExecutor/index.js";
import { GOV_PROGRAM_ID, USDC_MINT_ID } from "../src/constants.js";
import { GuardError } from "../src/errors.js";
import { decodeCpwtData, decodeCreateIntentData, nativeTreasury, planBatch } from "../src/guard/index.js";
import {
  OUT,
  attacker,
  cb,
  check,
  compile,
  cpwtIx,
  execIntentIx,
  executeTxIx,
  innerIntent,
  intent,
  jupSetupAta,
  lighthouseAssert,
  policy,
  prefund,
  setupIx,
  vaultAuthority,
} from "./guard-builders.js";
import { me } from "./helpers.js";

const LABELS = ["setup", "cpwt", "executeTransaction", "executeIntent"] as const;
type Label = (typeof LABELS)[number];
const baseIx: Record<Label, () => TransactionInstruction> = {
  setup: () => setupIx(),
  cpwt: () => cpwtIx(),
  executeTransaction: () => executeTxIx(),
  executeIntent: () => execIntentIx(),
};

describe("checkOpenTx accepts plain Ride opens", () => {
  it("setup, cpwt, executeTransaction, executeIntent", () => {
    expect(() => check(compile([...cb(), setupIx()]), "setup")).not.toThrow();
    expect(() => check(compile([...cb(), cpwtIx()]), "cpwt")).not.toThrow();
    expect(() => check(compile([...cb(), executeTxIx()]), "executeTransaction")).not.toThrow();
    const r = check(compile([prefund(), ...cb(), jupSetupAta(), execIntentIx(), lighthouseAssert()]), "executeIntent");
    expect(r.intent?.equals(intent)).toBe(true);
  });
  it("a shorter ride than asked, a heap frame and a loaded-data limit", () => {
    expect(() => check(compile([...cb(), cpwtIx({ period: 600 })]), "cpwt")).not.toThrow();
    const loadedDataLimit = new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([4, 0, 0, 16, 0]) });
    const extras = [ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }), loadedDataLimit];
    expect(() => check(compile([...extras, ...cb(), setupIx()]), "setup")).not.toThrow();
  });
});

describe("checkOpenTx refuses programs a Ride open never calls", () => {
  const myUsdc = getAssociatedTokenAddressSync(USDC_MINT_ID, me.publicKey);
  const NEVER_CALLED = /never calls directly/;
  const MOVES_SOL = /moves SOL in a way/;
  const LIGHTHOUSE = /unexpected Lighthouse/;
  const cases: [string, () => TransactionInstruction, Record<Label, RegExp>][] = [
    ["SPL transfer of the wallet's USDC", () => createTransferInstruction(myUsdc, attacker, me.publicKey, 1_000_000_000n), all(NEVER_CALLED)],
    ["SPL approve", () => createApproveInstruction(myUsdc, attacker, me.publicKey, 2n ** 64n - 1n), all(NEVER_CALLED)],
    ["SPL set authority", () => createSetAuthorityInstruction(myUsdc, me.publicKey, AuthorityType.AccountOwner, attacker), all(NEVER_CALLED)],
    [
      "SOL transfer to an attacker",
      () => SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: attacker, lamports: 5_000_000 }),
      { setup: MOVES_SOL, cpwt: MOVES_SOL, executeTransaction: MOVES_SOL, executeIntent: /vault authority/ },
    ],
    [
      "System assign",
      () => SystemProgram.assign({ accountPubkey: me.publicKey, programId: attacker }),
      { setup: MOVES_SOL, cpwt: MOVES_SOL, executeTransaction: MOVES_SOL, executeIntent: /unexpected system instruction/ },
    ],
    [
      "top-level Jupiter route",
      () => new TransactionInstruction({ programId: JUPITER_V6_PROGRAM_ID, keys: [{ pubkey: me.publicKey, isSigner: true, isWritable: true }], data: Buffer.from([0xe5]) }),
      all(NEVER_CALLED),
    ],
    [
      "Lighthouse MemoryWrite",
      () =>
        new TransactionInstruction({
          programId: new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"),
          keys: [{ pubkey: me.publicKey, isSigner: true, isWritable: true }],
          data: Buffer.from([0, 0]),
        }),
      all(LIGHTHOUSE),
    ],
  ];
  function all(re: RegExp): Record<Label, RegExp> {
    return { setup: re, cpwt: re, executeTransaction: re, executeIntent: re };
  }
  for (const [name, make, reasons] of cases) {
    for (const label of LABELS) {
      it(`${name} in ${label}`, () => {
        expect(() => check(compile([...cb(), baseIx[label](), make()]), label)).toThrow(reasons[label]);
      });
    }
  }
});

describe("the wallet may sit only in the slots a Ride open needs", () => {
  const SLOT = /slot a Ride open never needs/;
  const slotCases: [Label, () => TransactionInstruction, number[]][] = [
    ["setup", () => setupIx(), [1, 4]],
    ["cpwt", () => cpwtIx(), [5, 6]],
    ["executeTransaction", () => executeTxIx(), []],
    ["executeIntent", () => execIntentIx(), [0]],
  ];
  for (const [label, make, allowed] of slotCases) {
    const n = make().keys.length;
    for (let slot = 0; slot < n; slot++) {
      if (allowed.includes(slot)) continue;
      it(`${label}: wallet in slot ${slot}`, () => {
        const ix = make();
        ix.keys[slot] = { ...ix.keys[slot]!, pubkey: me.publicKey };
        expect(() => check(compile([...cb(), ix]), label)).toThrow(SLOT);
      });
    }
  }
  it("a token-account create may use the wallet only as payer or owner", () => {
    for (const slot of [1, 3]) {
      const ix = jupSetupAta();
      ix.keys[slot] = { ...ix.keys[slot]!, pubkey: me.publicKey };
      expect(() => check(compile([...cb(), ix, execIntentIx()]), "executeIntent")).toThrow(SLOT);
    }
    const odd = createAssociatedTokenAccountIdempotentInstruction(attacker, Keypair.generate().publicKey, vaultAuthority, me.publicKey);
    expect(() => check(compile([...cb(), odd, execIntentIx()]), "executeIntent")).toThrow(SLOT);
  });
  it("a prefund to the wallet itself", () => {
    expect(() => check(compile([prefund(me.publicKey), ...cb(), execIntentIx()]), "executeIntent")).toThrow(SLOT);
  });
  it("the wallet in the swap route", () => {
    expect(() => check(compile([...cb(), execIntentIx({ route: [me.publicKey] })]), "executeIntent")).toThrow(SLOT);
  });
  it("the wallet passed into the proposal's instruction", () => {
    expect(() => check(compile([...cb(), executeTxIx({ extra: [me.publicKey] })]), "executeTransaction")).toThrow(SLOT);
  });
  it("the wallet inside the proposal's trade", () => {
    expect(() => check(compile([...cb(), cpwtIx({ inner: innerIntent({ treasury: me.publicKey }) })]), "cpwt")).toThrow(/uses your wallet/);
  });
});

describe("checkOpenTx pins each step to this vault, token and trade", () => {
  const secondGovIx = () => new TransactionInstruction({ programId: GOV_PROGRAM_ID, keys: [{ pubkey: me.publicKey, isSigner: true, isWritable: true }], data: Buffer.from([26]) });
  const otherGov = Keypair.generate().publicKey;
  const truncatedExec = () => {
    const ix = execIntentIx();
    return new TransactionInstruction({ programId: ix.programId, keys: ix.keys.slice(0, 11), data: ix.data });
  };
  const cpwtByOther = () => {
    const ix = cpwtIx();
    ix.keys[5] = { pubkey: attacker, isSigner: false, isWritable: false }; // governance authority
    return ix;
  };
  const notOnePerProposal = { programId: innerIntent().programId, keys: innerIntent().keys, data: innerIntent().data };
  it.each<[string, () => ReturnType<typeof compile>, Label, RegExp]>([
    ["fee payer is not the wallet", () => compile([...cb(), setupIx()], attacker), "setup", /fee payer/],
    ["an unknown label", () => compile([...cb(), setupIx()]), "autoSwap" as Label, /unknown transaction/],
    ["setup: another realm", () => compile([...cb(), setupIx({ realm: attacker })]), "setup", /realm/],
    ["setup: bond coin not USDC", () => compile([...cb(), setupIx({ mint: attacker })]), "setup", /not USDC/],
    ["setup: two governance instructions", () => compile([...cb(), setupIx(), setupIx()]), "setup", /exactly one governance/],
    ["executeTransaction: another governance", () => compile([...cb(), executeTxIx({ governance: otherGov })]), "executeTransaction", /governance/],
    ["cpwt: a vote", () => compile([...cb(), cpwtIx({ vote: true })]), "cpwt", /vote/],
    ["cpwt: a second governance instruction", () => compile([...cb(), cpwtIx(), secondGovIx()]), "cpwt", /is not CreateProposalWithTransactions/],
    ["cpwt: someone else's ride", () => compile([...cb(), cpwtByOther()]), "cpwt", /not yours/],
    ["cpwt: impact resolution", () => compile([...cb(), cpwtIx({ impact: true })]), "cpwt", /impact/],
    ["cpwt: bond coin not USDC", () => compile([...cb(), cpwtIx({ mint: attacker })]), "cpwt", /not USDC/],
    ["cpwt: another realm", () => compile([...cb(), cpwtIx({ realm: attacker })]), "cpwt", /realm/],
    [
      "cpwt: another governance",
      () => compile([...cb(), cpwtIx({ governance: otherGov, inner: innerIntent({ treasury: nativeTreasury(otherGov) }) })]),
      "cpwt",
      /governance/,
    ],
    ["cpwt: a longer ride than asked", () => compile([...cb(), cpwtIx({ period: 7200 })]), "cpwt", /ride length/],
    ["cpwt: two transactions", () => compile([...cb(), cpwtIx({ transactions: [[notOnePerProposal], [notOnePerProposal]] })]), "cpwt", /exactly one trade/],
    ["cpwt: two instructions", () => compile([...cb(), cpwtIx({ transactions: [[notOnePerProposal, notOnePerProposal]] })]), "cpwt", /exactly one trade/],
    [
      "cpwt: the trade is not the trade executor",
      () => compile([...cb(), cpwtIx({ inner: { ...notOnePerProposal, programId: attacker } })]),
      "cpwt",
      /trade executor/,
    ],
    ["cpwt: the trade is too big", () => compile([...cb(), cpwtIx({ inner: innerIntent({ total: 2_000_000_000n }) })]), "cpwt", /trade of/],
    ["cpwt: the trade swaps elsewhere", () => compile([...cb(), cpwtIx({ inner: innerIntent({ swap: attacker }) })]), "cpwt", /Jupiter/],
    ["cpwt: the trade is paid by another treasury", () => compile([...cb(), cpwtIx({ inner: innerIntent({ treasury: attacker }) })]), "cpwt", /treasury/],
    ["cpwt: the trade buys another token", () => compile([...cb(), cpwtIx({ inner: innerIntent({ out: attacker }) })]), "cpwt", /different token/],
    ["cpwt: the trade has no minimum output", () => compile([...cb(), cpwtIx({ inner: innerIntent({ minOutput: 0n }) })]), "cpwt", /minimum output/],
    ["executeIntent: another intent", () => compile([...cb(), execIntentIx({ intent: Keypair.generate().publicKey })]), "executeIntent", /different intent/],
    ["executeIntent: a non-Jupiter swap", () => compile([...cb(), execIntentIx({ swap: attacker })]), "executeIntent", /Jupiter/],
    ["executeIntent: another token", () => compile([...cb(), execIntentIx({ out: attacker })]), "executeIntent", /different token/],
    ["executeIntent: another treasury", () => compile([...cb(), execIntentIx({ treasury: attacker })]), "executeIntent", /treasury/],
    ["executeIntent: input not USDC", () => compile([...cb(), execIntentIx({ input: attacker })]), "executeIntent", /not USDC/],
    ["executeIntent: another executor", () => compile([...cb(), execIntentIx({ executor: attacker })]), "executeIntent", /executor/],
    ["executeIntent: missing accounts", () => compile([...cb(), truncatedExec()]), "executeIntent", /missing accounts/],
    ["executeIntent: a governance call", () => compile([...cb(), cpwtIx()]), "executeIntent", /governance program where a Ride open never does/],
    ["executeIntent: no execute_intent", () => compile([...cb(), jupSetupAta()]), "executeIntent", /exactly one execute_intent/],
    ["cpwt: a trade-executor call", () => compile([...cb(), execIntentIx()]), "cpwt", /outside executeIntent/],
    ["executeIntent: too many token-account creates", () => compile([...cb(), ...Array.from({ length: 5 }, jupSetupAta), execIntentIx()]), "executeIntent", /too many/],
    ["executeIntent: a prefund that is too big", () => compile([prefund(vaultAuthority, 50_000_000), ...cb(), execIntentIx()]), "executeIntent", /prefund/],
    ["executeIntent: a prefund elsewhere", () => compile([prefund(attacker), ...cb(), execIntentIx()]), "executeIntent", /vault authority/],
    ["executeIntent: two prefunds", () => compile([prefund(), prefund(), ...cb(), execIntentIx()]), "executeIntent", /moves SOL/],
  ])("%s", (_name, make, label, re) => {
    expect(() => check(make(), label)).toThrow(re);
  });

  it("a cpwt with a trailing byte cannot be read", () => {
    const ix = cpwtIx();
    const padded = new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data: Buffer.concat([ix.data, Buffer.from([0])]) });
    expect(() => check(compile([...cb(), padded]), "cpwt")).toThrow(/cannot read the proposal/);
  });
  it("a cpwt the build did not report a bond for, or a bond above the cap", () => {
    expect(() => check(compile([...cb(), cpwtIx({ bond: 500_000_000n })]), "cpwt")).toThrow(/bond/);
    expect(() => check(compile([...cb(), cpwtIx({ bond: 500_000_000n })]), "cpwt", policy({ bondAtoms: 500_000_000n }))).toThrow(/cap/);
    expect(() => check(compile([...cb(), cpwtIx()]), "cpwt", policy({ bondAtoms: undefined }))).toThrow(/did not say/);
  });
  it("an instruction that points past the transaction's accounts", () => {
    const tx = compile([...cb(), setupIx()]);
    tx.message.compiledInstructions[2]!.accountKeyIndexes[0] = 250;
    expect(() => check(tx, "setup")).toThrow(/not in the transaction/);
  });
  it("more signers than a Ride open has", () => {
    const tx = compile([...cb(), setupIx()]);
    tx.message.header.numRequiredSignatures = 2;
    expect(() => check(tx, "setup")).toThrow(/more signers/);
  });
  it("refusals are GuardErrors", () => {
    expect(() => check(compile([...cb(), setupIx({ realm: attacker })]), "setup")).toThrow(GuardError);
  });
  it("the output token comes from the policy", () => {
    expect(() => check(compile([...cb(), execIntentIx()]), "executeIntent", policy({ outputMint: OUT }))).not.toThrow();
  });
});

describe("checkOpenTx bounds the compute budget", () => {
  it("refuses a priority fee that burns SOL, and a second limit", () => {
    expect(() => check(compile([...cb(1_400_000, 2_000_000_000), setupIx()]), "setup")).toThrow(/priority fee/);
    expect(() => check(compile([...cb(), ComputeBudgetProgram.setComputeUnitLimit({ units: 1000 }), setupIx()]), "setup")).toThrow(/compute budget/);
    expect(() => check(compile([...cb(1_500_000), setupIx()]), "setup")).toThrow(/compute limit/);
  });
  it("without a limit, prices the default 200,000 units per instruction", () => {
    expect(() => check(compile([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000_000 }), setupIx()]), "setup")).toThrow(/priority fee/);
    expect(() => check(compile([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000 }), setupIx()]), "setup")).not.toThrow();
  });
  it("refuses a heap frame over 256 KiB, an unknown kind, and a budget instruction with accounts", () => {
    expect(() => check(compile([ComputeBudgetProgram.requestHeapFrame({ bytes: 512 * 1024 }), setupIx()]), "setup")).toThrow(/compute budget/);
    const unknown = new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([9, 0, 0, 0, 0]) });
    expect(() => check(compile([unknown, setupIx()]), "setup")).toThrow(/compute budget/);
    const withAccounts = new TransactionInstruction({
      programId: ComputeBudgetProgram.programId,
      keys: [{ pubkey: attacker, isSigner: false, isWritable: false }],
      data: Buffer.from([2, 0, 0, 0, 0]),
    });
    expect(() => check(compile([withAccounts, setupIx()]), "setup")).toThrow(/malformed compute budget/);
  });
  it("accepts a 2,000,000-lamport priority fee", () => {
    expect(() => check(compile([...cb(1_400_000, 1_428_571), setupIx()]), "setup")).not.toThrow();
  });
});

describe("strict decoders", () => {
  it("cpwt data: refuses trailing bytes and a bad option tag", () => {
    const data = cpwtIx().data;
    expect(decodeCpwtData(data).sowellianArgs?.bondAmount).toBe(10_000_000n);
    expect(() => decodeCpwtData(Buffer.concat([data, Buffer.from([0])]))).toThrow(/trailing bytes/);
    const badTag = Buffer.from(data);
    const sowellianTag = data.length - (4 + 1 + 8) - 1; // the tag before Some(u32 evaluationPeriod, bool impactEnabled, u64 bondAmount)
    badTag[sowellianTag] = 2;
    expect(() => decodeCpwtData(badTag)).toThrow(/invalid option tag/);
  });
  it("create_intent data: refuses trailing bytes and a bad option tag", () => {
    const data = innerIntent().data;
    expect(decodeCreateIntentData(data).totalInputAmount).toBe(60_000_000n);
    expect(() => decodeCreateIntentData(Buffer.concat([data, Buffer.from([0])]))).toThrow(/trailing bytes/);
    const badTag = Buffer.from(data);
    badTag[8 + 5 * 8 + 32] = 2; // the first option: bet
    expect(() => decodeCreateIntentData(badTag)).toThrow(/invalid option tag/);
  });
});

describe("planBatch", () => {
  const L = (...labels: string[]) => labels.map((label) => ({ label }));
  it("refuses labels this server never asks for, repeats and wrong order", () => {
    expect(() => planBatch(L("autoSwap", "cpwt"), [], false)).toThrow(GuardError);
    expect(() => planBatch(L("cpwt", "castSecondary"), [], false)).toThrow(GuardError);
    expect(() => planBatch(L("cpwt", "cpwt"), [], false)).toThrow(GuardError);
    expect(() => planBatch(L("executeIntent", "cpwt"), [], false)).toThrow(GuardError);
  });
  it("signs the normal batch", () => {
    expect(planBatch(L("setup", "cpwt", "executeTransaction", "executeIntent"), [], false)).toBe("sign");
  });
  it("later rounds sign only the remaining execute steps, never cpwt again", () => {
    expect(planBatch(L("executeIntent"), ["setup", "cpwt", "executeTransaction"], true)).toBe("sign");
    expect(planBatch(L("setup", "cpwt", "executeTransaction"), ["cpwt", "executeTransaction"], true)).toBe("wait");
    expect(planBatch(L("executeTransaction", "executeIntent"), ["cpwt", "executeTransaction"], true)).toBe("wait");
    expect(planBatch(L("executeTransaction", "executeIntent"), ["cpwt"], true)).toBe("sign");
  });
});
