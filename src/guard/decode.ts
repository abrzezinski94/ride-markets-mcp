/** Strict decoders: reject trailing bytes and bad option tags, so the guard reads exactly what the program will. */
import * as gov from "@realms-today/sowell-governance";
import { IX_CREATE_INTENT } from "@realms-today/sowell-governance/dist/tradeExecutor/index.js";

export const ANCHOR_DISCRIMINATOR_LEN = 8;

function strictOption<T>(r: gov.BorshReader, read: (r: gov.BorshReader) => T): T | null {
  const tag = r.readU8();
  if (tag === 0) return null;
  if (tag !== 1) throw new Error(`invalid option tag ${tag}`);
  return read(r);
}

function assertConsumed(r: gov.BorshReader): void {
  if (r.remaining() !== 0) throw new Error(`${r.remaining()} trailing bytes`);
}

export function decodeCpwtData(data: Buffer) {
  const r = new gov.BorshReader(data);
  if (r.readU8() !== gov.GovernanceInstruction.CreateProposalWithTransactions) throw new Error("not a CPWT instruction");
  const out = {
    name: r.readString(),
    descriptionLink: r.readString(),
    proposalSeed: r.readPubkey(),
    maxVotingTime: strictOption(r, (r) => r.readU32()),
    transactions: r.readVec(gov.readProposalTransactionInputCompact),
    finalize: r.readBool(),
    vote: r.readBool(),
    sowellianArgs: strictOption(r, gov.readSowellianProposalArgs),
  };
  assertConsumed(r);
  return out;
}

export function decodeCreateIntentData(data: Buffer) {
  if (data.length < ANCHOR_DISCRIMINATOR_LEN || !data.subarray(0, ANCHOR_DISCRIMINATOR_LEN).equals(IX_CREATE_INTENT)) {
    throw new Error("not trade-executor create_intent");
  }
  const r = new gov.BorshReader(data.subarray(ANCHOR_DISCRIMINATOR_LEN));
  const out = {
    intentId: r.readU64(),
    totalInputAmount: r.readU64(),
    minOutput: r.readU64(),
    maxOutput: r.readU64(),
    expiry: r.readI64(),
    swapProgram: r.readPubkey(),
    bet: strictOption(r, (r) => r.readPubkey()),
    forwardIntentId: strictOption(r, (r) => r.readPubkey()),
    maxInputPerExecution: strictOption(r, (r) => r.readU64()),
    cooldownSeconds: strictOption(r, (r) => r.readI64()),
    tipBps: strictOption(r, (r) => r.readU16()),
  };
  assertConsumed(r);
  return out;
}
