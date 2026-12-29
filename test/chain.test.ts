import { afterEach, describe, expect, it, vi } from "vitest";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { closeCallMessage, confirm, readTokenAmount, rideExitMessage, sessionMessage, signSession } from "../src/chain.js";
import { ConfirmTimeoutError, TxFailedError } from "../src/errors.js";
import { me } from "./helpers.js";

describe("signed messages match the Ride API formats", () => {
  it("session: back-dated 60 s, valid 24 h, verifiable", () => {
    const s = signSession(me, 1_000_000);
    expect(s.walletSignedAt).toBe(1_000_000 - 60);
    expect(s.walletValidUntil - s.walletSignedAt).toBe(86_400);
    const msg = sessionMessage(me.publicKey.toBase58(), s.walletSignedAt, s.walletValidUntil);
    expect(msg).toBe(`ride.markets:ledger-session:${me.publicKey.toBase58()}:${s.walletSignedAt}:${s.walletValidUntil}`);
    expect(nacl.sign.detached.verify(new TextEncoder().encode(msg), bs58.decode(s.walletSig), me.publicKey.toBytes())).toBe(true);
  });
  it("close-call and ride-exit", () => {
    expect(closeCallMessage("PK", 5)).toBe("ride.markets:close-call:PK:5");
    expect(rideExitMessage(5, "-", "r2000", "r1000", ["A", "B"])).toBe("ride.markets:ride-exit:v2:5:-:r2000:r1000:A,B");
  });
});

describe("readTokenAmount", () => {
  it("reads the u64 at offset 64, and 0 for short or missing data", () => {
    const data = Buffer.alloc(165);
    data.writeBigUInt64LE(123_456n, 64);
    expect(readTokenAmount(data)).toBe(123_456n);
    expect(readTokenAmount(Buffer.alloc(71))).toBe(0n);
    expect(readTokenAmount(null)).toBe(0n);
  });
});

describe("confirm", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps polling through RPC errors", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const conn = {
      getSignatureStatuses: async () => {
        if (calls++ === 0) throw new Error("ECONNRESET");
        return { value: [{ confirmationStatus: "confirmed", err: null }] };
      },
    };
    const done = confirm(conn as never, "sig", { timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(done).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });
  it("fails at once on an on-chain error", async () => {
    const conn = { getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: { Custom: 1 } }] }) };
    await expect(confirm(conn as never, "sig", { timeoutMs: 10_000 })).rejects.toBeInstanceOf(TxFailedError);
  });
  it("times out with ConfirmTimeoutError and re-sends the same bytes meanwhile", async () => {
    vi.useFakeTimers();
    const sendRawTransaction = vi.fn(async () => "sig");
    const conn = { getSignatureStatuses: async () => ({ value: [null] }), sendRawTransaction };
    const done = confirm(conn as never, "sig", { timeoutMs: 6_000, raw: new Uint8Array([1]) });
    const settled = expect(done).rejects.toBeInstanceOf(ConfirmTimeoutError);
    await vi.advanceTimersByTimeAsync(7_000);
    await settled;
    expect(sendRawTransaction).toHaveBeenCalled();
  });
});
