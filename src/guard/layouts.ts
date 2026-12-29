/** Account slots and instruction tags the guard checks, from each program's instruction layout. */
import { PublicKey } from "@solana/web3.js";

export const COMPUTE_BUDGET_ID = new PublicKey("ComputeBudget111111111111111111111111111111");
export const SYSTEM_PROGRAM_ID = new PublicKey("11111111111111111111111111111111");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const LIGHTHOUSE_ID = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");

export const ComputeBudgetIx = {
  RequestHeapFrame: 1,
  SetComputeUnitLimit: 2,
  SetComputeUnitPrice: 3,
  SetLoadedAccountsDataSizeLimit: 4,
} as const;
/** tag (1) + u32 */
export const COMPUTE_BUDGET_U32_IX_LEN = 5;
/** tag (1) + u64 */
export const COMPUTE_BUDGET_U64_IX_LEN = 9;
export const MAX_HEAP_FRAME_BYTES = 256 * 1024;
/** Compute units Solana grants each instruction when a transaction sets no limit. */
export const DEFAULT_CU_PER_IX = 200_000;
export const MICRO_LAMPORTS_PER_LAMPORT = 1_000_000n;

/** System program Transfer: u32 tag 2, then u64 lamports. */
export const SYSTEM_TRANSFER_TAG = 2;
export const SYSTEM_TRANSFER_IX_LEN = 12;
export const SystemTransferAccounts = { from: 0, to: 1 } as const;

/** Associated token program: Create (0) and CreateIdempotent (1); an empty data field is the legacy Create. */
export const ATA_CREATE_TAGS: readonly number[] = [0, 1];
export const AtaCreateAccounts = { payer: 0, associatedAccount: 1, owner: 2, mint: 3 } as const;

/** Lighthouse tags 0 and 1 write and close memory accounts (they take a payer); 2 and up are read-only asserts. */
export const LIGHTHOUSE_FIRST_ASSERT_TAG = 2;

/** Trade executor execute_intent. */
export const ExecuteIntentAccounts = { executor: 0, intent: 1, treasury: 2, inputMint: 9, outputMint: 10, swapProgram: 11 } as const;
export const EXECUTE_INTENT_MIN_ACCOUNTS = ExecuteIntentAccounts.swapProgram + 1;

/** Trade executor create_intent, as embedded in the proposal. */
export const CreateIntentAccounts = { payer: 0, treasury: 1, inputMint: 6, outputMint: 7 } as const;

/** Governance CreateTokenOwnerRecord (the "setup" step). */
export const SetupAccounts = { realm: 0, governingTokenOwner: 1, governingTokenMint: 3, payer: 4 } as const;

/** Governance ExecuteTransaction. */
export const ExecuteTransactionAccounts = { governance: 0 } as const;

/** Governance CreateProposalWithTransactions (the "cpwt" step). */
export const CpwtAccounts = { realm: 0, governance: 2, governingTokenMint: 4, governanceAuthority: 5, payer: 6 } as const;
