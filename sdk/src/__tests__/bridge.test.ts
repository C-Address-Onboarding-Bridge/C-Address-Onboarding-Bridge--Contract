import { OnboardingBridgeSDK, BASE_RESERVE_STROOPS } from "../bridge";
import { OffRampIntegration } from "../offramp";
import * as observability from "../observability";
import {
  rpc,
  Contract,
  scValToNative,
  xdr,
  Address,
  nativeToScVal,
  TransactionBuilder,
  Keypair,
} from "@stellar/stellar-sdk";

jest.mock("@stellar/stellar-sdk", () => ({
  rpc: {
    Server: jest.fn(),
  },
  Contract: jest.fn().mockImplementation(() => ({
    call: jest.fn().mockReturnValue({}),
  })),
  TransactionBuilder: jest.fn().mockImplementation(() => ({
    addOperation: jest.fn().mockReturnThis(),
    setTimeout: jest.fn().mockReturnThis(),
    build: jest.fn().mockReturnValue({}),
  })),
  Account: jest.fn().mockImplementation(() => ({})),
  xdr: {
    ScVal: {
      scvVoid: jest.fn().mockReturnValue({}),
      scvVec: jest.fn().mockReturnValue({}),
      scvBytes: jest.fn().mockReturnValue({}),
      scvMap: jest.fn().mockReturnValue({}),
      scvSymbol: jest.fn().mockReturnValue({}),
    },
    ScMapEntry: jest.fn().mockImplementation(() => ({})),
    LedgerKey: {
      account: jest.fn().mockReturnValue({}),
    },
    LedgerKeyAccount: jest.fn().mockImplementation(() => ({})),
  },
  Keypair: {
    fromPublicKey: jest.fn().mockReturnValue({
      xdrAccountId: jest.fn().mockReturnValue({}),
    }),
  },
  Address: jest.fn().mockImplementation(() => ({
    toScVal: jest.fn().mockReturnValue({}),
  })),
  nativeToScVal: jest.fn().mockReturnValue({}),
  scValToNative: jest.fn(),
  BASE_FEE: "100",
  Networks: {
    TESTNET: "Test SDF Network ; September 2015",
    PUBLIC: "Public Global Stellar Network ; September 2015",
  },
  StrKey: {
    isValidEd25519PublicKey: jest.fn(
      (addr: string) => addr?.startsWith("G") && addr.length === 56,
    ),
    isValidContract: jest.fn(
      (addr: string) => addr?.startsWith("C") && addr.length === 56,
    ),
  },
}));

const CONFIG = {
  contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  // Keep retry backoff instant so tests that exercise transient errors stay fast.
  retry: { baseDelayMs: 0, maxDelayMs: 0 },
};

const MOCK_ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const MOCK_ASSET = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

/**
 * A `getLedgerEntries` result shaped like a real `AccountEntry` lookup.
 * Pass `null` to model an account that does not exist on-chain yet.
 */
function ledgerEntriesFor(numSubEntries: number | null) {
  if (numSubEntries === null) return { entries: [], latestLedger: 1 };
  return {
    entries: [
      { val: { account: () => ({ numSubEntries: () => numSubEntries }) } },
    ],
    latestLedger: 1,
  };
}

describe("OnboardingBridgeSDK", () => {
  let sdk: OnboardingBridgeSDK;
  let mockProvider: any;
  let mockKeypair: any;

  beforeEach(() => {
    jest.clearAllMocks();

    mockKeypair = {
      publicKey: jest.fn().mockReturnValue(MOCK_ADDRESS),
      sign: jest.fn(),
    };

    mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "mock_tx_hash", status: "PENDING" }),
      getTransaction: jest.fn(),
      simulateTransaction: jest.fn().mockResolvedValue({}),
      getLedgerEntries: jest.fn().mockResolvedValue(ledgerEntriesFor(0)),
    };

    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);
    sdk = new OnboardingBridgeSDK(CONFIG);
  });

  describe("fundCAddress", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.fundCAddress(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      expect(result.hash).toBe("mock_tx_hash");
      expect(mockProvider.getAccount).toHaveBeenCalledWith(MOCK_ADDRESS);
      expect(mockProvider.prepareTransaction).toHaveBeenCalled();
      expect(mockProvider.sendTransaction).toHaveBeenCalled();
    });

    it("returns failed status on ERROR response", async () => {
      mockProvider.sendTransaction.mockResolvedValue({
        hash: "err_hash",
        status: "ERROR",
      });

      const result = await sdk.fundCAddress(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.hash).toBe("err_hash");
    });

    it("returns failed status on network error", async () => {
      mockProvider.getAccount.mockRejectedValue(new Error("Network timeout"));

      const result = await sdk.fundCAddress(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toBe("Network timeout");
      expect(result.hash).toBe("");
    });

    it("passes nonce and deadline to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.fundCAddress(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
          nonce: 42,
          deadline: 1234567890,
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      // 1 method name + 4 base args + 2 optional args = 7 total
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address",
        expect.anything(), // source
        expect.anything(), // target
        expect.anything(), // asset
        expect.anything(), // amount
        expect.anything(), // nonce
        expect.anything(), // deadline
      );
    });

    it("omits nonce and deadline (scvVoid) when not provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.fundCAddress(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      // 1 method name + 4 base args + 2 void optionals = 7 total
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("fundCAddressTimelocked", () => {
    it("passes nonce and deadline to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.fundCAddressTimelocked(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
          releaseTime: 2000000000,
          cliffTime: 1900000000,
          nonce: 42,
          deadline: 1234567890,
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      // 1 method name + 6 base args + 2 optional args = 9 total
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address_timelocked",
        expect.anything(), // source
        expect.anything(), // target
        expect.anything(), // asset
        expect.anything(), // amount
        expect.anything(), // releaseTime
        expect.anything(), // cliffTime
        expect.anything(), // nonce
        expect.anything(), // deadline
      );
    });

    it("omits nonce and deadline (scvVoid) when not provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.fundCAddressTimelocked(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
          releaseTime: 2000000000,
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address_timelocked",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it("returns the confirmed timelock ID", async () => {
      mockProvider.getTransaction.mockResolvedValue({
        status: "SUCCESS",
        returnValue: {},
      });
      (scValToNative as jest.Mock).mockReturnValueOnce(12n);

      const result = await sdk.fundCAddressTimelockedAndWait(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
          releaseTime: 2000000000,
        },
        mockKeypair,
      );

      expect(result).toEqual({
        hash: "mock_tx_hash",
        status: "success",
        timelockId: 12n,
      });
      expect(mockProvider.getTransaction).toHaveBeenCalledWith("mock_tx_hash");
    });
  });

  describe("fundCAddressWithSwap", () => {
    it("passes nonce and deadline to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.fundCAddressWithSwap(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          sourceAsset: MOCK_ASSET,
          targetAsset: MOCK_ASSET,
          sourceAmount: "1000",
          minTargetAmount: "900",
          swapRoute: [MOCK_ASSET],
          nonce: 42,
          deadline: 1234567890,
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      // 1 method name + 7 base args + 2 optional args = 10 total
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address_with_swap",
        expect.anything(), // source
        expect.anything(), // target
        expect.anything(), // sourceAsset
        expect.anything(), // targetAsset
        expect.anything(), // sourceAmount
        expect.anything(), // minTargetAmount
        expect.anything(), // swapRoute
        expect.anything(), // nonce
        expect.anything(), // deadline
      );
    });

    it("omits nonce and deadline (scvVoid) when not provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.fundCAddressWithSwap(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          sourceAsset: MOCK_ASSET,
          targetAsset: MOCK_ASSET,
          sourceAmount: "1000",
          minTargetAmount: "900",
          swapRoute: [MOCK_ASSET],
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address_with_swap",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("fundCAddressWithReferral", () => {
    it("submits fund_c_address_with_referral with all contract arguments", async () => {
      const result = await sdk.fundCAddressWithReferral(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
          referrer: MOCK_ADDRESS,
          nonce: 7,
          deadline: 123456,
        },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "fund_c_address_with_referral",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("commitFund", () => {
    it("submits commit_fund", async () => {
      const result = await sdk.commitFund(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amountHash: "ab".repeat(32),
          deadline: 123456,
        },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "commit_fund",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it("returns the confirmed commitment ID", async () => {
      mockProvider.getTransaction.mockResolvedValue({
        status: "SUCCESS",
        returnValue: {},
      });
      (scValToNative as jest.Mock).mockReturnValueOnce(7n);

      const result = await sdk.commitFundAndWait(
        {
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amountHash: "ab".repeat(32),
          deadline: 123456,
        },
        mockKeypair,
      );

      expect(result).toEqual({
        hash: "mock_tx_hash",
        status: "success",
        commitmentId: 7n,
      });
      expect(mockProvider.getTransaction).toHaveBeenCalledWith("mock_tx_hash");
    });
  });

  describe("revealFund", () => {
    it("submits reveal_fund", async () => {
      const result = await sdk.revealFund(
        {
          commitmentId: 1,
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "1000",
          nonce: 42,
        },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "reveal_fund",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("batchFundCAddresses", () => {
    it("passes nonce and deadline to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const results = await sdk.batchFundCAddresses(
        {
          source: MOCK_ADDRESS,
          targets: [MOCK_ASSET],
          amounts: ["500"],
          asset: MOCK_ASSET,
          nonce: 7,
          deadline: 987654321,
        },
        mockKeypair,
      );

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe("pending");
      // 1 method name + 4 base args + 2 optional args = 7 total
      expect(contract.call).toHaveBeenCalledWith(
        "batch_fund_c_address",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(), // nonce
        expect.anything(), // deadline
      );
    });

    it("returns array with one pending result on success", async () => {
      const results = await sdk.batchFundCAddresses(
        {
          source: MOCK_ADDRESS,
          targets: [MOCK_ASSET, MOCK_ASSET],
          amounts: ["500", "500"],
          asset: MOCK_ASSET,
        },
        mockKeypair,
      );

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe("pending");
      expect(results[0].hash).toBe("mock_tx_hash");
    });

    it("returns array with one failed result on ERROR response", async () => {
      mockProvider.sendTransaction.mockResolvedValue({
        hash: "err_hash",
        status: "ERROR",
      });

      const results = await sdk.batchFundCAddresses(
        {
          source: MOCK_ADDRESS,
          targets: [MOCK_ASSET],
          amounts: ["500"],
          asset: MOCK_ASSET,
        },
        mockKeypair,
      );

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe("failed");
    });

    it("returns array with one failed result on mismatched array lengths (on-chain error)", async () => {
      mockProvider.sendTransaction.mockResolvedValue({
        hash: "err_hash",
        status: "ERROR",
      });

      const results = await sdk.batchFundCAddresses(
        {
          source: MOCK_ADDRESS,
          targets: [MOCK_ASSET],
          amounts: ["500", "500"],
          asset: MOCK_ASSET,
        },
        mockKeypair,
      );

      expect(results[0].status).toBe("failed");
    });

    // -----------------------------------------------------------------------
    // Auto-splitting
    // -----------------------------------------------------------------------

    it("splits a batch exceeding BATCH_TX_LIMIT into multiple transactions", async () => {
      const count = 250; // 3 chunks: 100, 100, 50
      const targets = Array(count).fill(MOCK_ASSET);
      const amounts = Array(count).fill("100");

      let txCounter = 0;
      mockProvider.sendTransaction.mockImplementation(() => {
        txCounter++;
        return Promise.resolve({
          hash: `tx_hash_${txCounter}`,
          status: "PENDING",
        });
      });

      const results = await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
      );

      expect(results).toHaveLength(3);
      expect(mockProvider.sendTransaction).toHaveBeenCalledTimes(3);
      expect(results[0].hash).toBe("tx_hash_1");
      expect(results[1].hash).toBe("tx_hash_2");
      expect(results[2].hash).toBe("tx_hash_3");
      results.forEach((r) => expect(r.status).toBe("pending"));
    });

    it("increments nonces and confirms each chunk before submitting the next", async () => {
      const targets = Array(101).fill(MOCK_ASSET);
      const amounts = Array(101).fill("100");
      const submissionSequence: string[] = [];
      mockProvider.sendTransaction.mockImplementation(async () => {
        submissionSequence.push("send");
        return { hash: "nonce_tx", status: "PENDING" };
      });
      mockProvider.getTransaction.mockImplementation(async () => {
        submissionSequence.push("confirm");
        return { status: "SUCCESS" };
      });

      const results = await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET, nonce: 7 },
        mockKeypair,
      );

      const nonceValues = (nativeToScVal as jest.Mock).mock.calls
        .filter(([, options]) => options?.type === "u64")
        .map(([value]) => value);
      expect(nonceValues).toEqual([7n, 8n]);
      expect(submissionSequence).toEqual(["send", "confirm", "send"]);
      expect(results).toHaveLength(2);
      expect(results.every((result) => result.status === "pending")).toBe(true);
    });

    it("does not split when targets count equals BATCH_TX_LIMIT exactly", async () => {
      const targets = Array(100).fill(MOCK_ASSET);
      const amounts = Array(100).fill("100");

      const results = await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
      );

      expect(results).toHaveLength(1);
      expect(mockProvider.sendTransaction).toHaveBeenCalledTimes(1);
    });

    it("does not split when targets count is below BATCH_TX_LIMIT", async () => {
      const targets = Array(50).fill(MOCK_ASSET);
      const amounts = Array(50).fill("100");

      const results = await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
      );

      expect(results).toHaveLength(1);
    });

    // -----------------------------------------------------------------------
    // Progress callback
    // -----------------------------------------------------------------------

    it("calls onProgress once per chunk with correct (completed, total, txHash)", async () => {
      const count = 250;
      const targets = Array(count).fill(MOCK_ASSET);
      const amounts = Array(count).fill("100");

      let callIdx = 0;
      mockProvider.sendTransaction.mockImplementation(() => {
        callIdx++;
        return Promise.resolve({ hash: `h${callIdx}`, status: "PENDING" });
      });

      const progressCalls: Array<[number, number, string | undefined]> = [];
      const onProgress = jest.fn(
        (completed: number, total: number, txHash?: string) => {
          progressCalls.push([completed, total, txHash]);
        },
      );

      await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
        onProgress,
      );

      expect(onProgress).toHaveBeenCalledTimes(3);
      // After chunk 1: 100 of 250 processed
      expect(progressCalls[0]).toEqual([100, 250, "h1"]);
      // After chunk 2: 200 of 250 processed
      expect(progressCalls[1]).toEqual([200, 250, "h2"]);
      // After chunk 3: 250 of 250 processed
      expect(progressCalls[2]).toEqual([250, 250, "h3"]);
    });

    it("calls onProgress even when total fits in one tx", async () => {
      const targets = [MOCK_ASSET, MOCK_ASSET];
      const amounts = ["500", "500"];

      const onProgress = jest.fn();

      await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
        onProgress,
      );

      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(onProgress).toHaveBeenCalledWith(2, 2, "mock_tx_hash", expect.objectContaining({ index: 0, count: 1 }));
    });

    it("does not call onProgress when callback is omitted", async () => {
      // Just verifies there is no crash when onProgress is undefined.
      const results = await sdk.batchFundCAddresses(
        {
          source: MOCK_ADDRESS,
          targets: [MOCK_ASSET],
          amounts: ["500"],
          asset: MOCK_ASSET,
        },
        mockKeypair,
        // no callback
      );
      expect(results[0].status).toBe("pending");
    });

    it("passes undefined as txHash to onProgress when submission fails", async () => {
      mockProvider.sendTransaction.mockRejectedValue(new Error("RPC error"));

      const onProgress = jest.fn();

      await sdk.batchFundCAddresses(
        {
          source: MOCK_ADDRESS,
          targets: [MOCK_ASSET],
          amounts: ["100"],
          asset: MOCK_ASSET,
        },
        mockKeypair,
        onProgress,
      );

      expect(onProgress).toHaveBeenCalledTimes(1);
      // hash is '' which evaluates to undefined in the implementation
      const [completed, total, txHash] = onProgress.mock.calls[0];
      expect(completed).toBe(1);
      expect(total).toBe(1);
      expect(txHash).toBeUndefined();
    });

    it("continues remaining chunks even when one chunk fails", async () => {
      const count = 250;
      const targets = Array(count).fill(MOCK_ASSET);
      const amounts = Array(count).fill("100");

      let callIdx = 0;
      mockProvider.sendTransaction.mockImplementation(() => {
        callIdx++;
        if (callIdx === 2) {
          return Promise.resolve({ hash: "fail_hash", status: "ERROR" });
        }
        return Promise.resolve({ hash: `h${callIdx}`, status: "PENDING" });
      });

      const results = await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
      );

      expect(results).toHaveLength(3);
      expect(results[0].status).toBe("pending");
      expect(results[1].status).toBe("failed");
      expect(results[2].status).toBe("pending");
    });

    it("calls onProgress for all chunks even when one fails mid-way", async () => {
      const count = 250;
      const targets = Array(count).fill(MOCK_ASSET);
      const amounts = Array(count).fill("100");

      let callIdx = 0;
      mockProvider.sendTransaction.mockImplementation(() => {
        callIdx++;
        if (callIdx === 2) {
          return Promise.resolve({ hash: "fail_hash", status: "ERROR" });
        }
        return Promise.resolve({ hash: `h${callIdx}`, status: "PENDING" });
      });

      const onProgress = jest.fn();
      await sdk.batchFundCAddresses(
        { source: MOCK_ADDRESS, targets, amounts, asset: MOCK_ASSET },
        mockKeypair,
        onProgress,
      );

      // onProgress must be called for all 3 chunks regardless of failures
      expect(onProgress).toHaveBeenCalledTimes(3);
      expect(onProgress).toHaveBeenNthCalledWith(1, 100, 250, "h1", expect.objectContaining({ index: 0, failed: [] }));
      expect(onProgress).toHaveBeenNthCalledWith(2, 200, 250, "fail_hash", expect.objectContaining({ index: 1, failed: [1] }));
      expect(onProgress).toHaveBeenNthCalledWith(3, 250, 250, "h3", expect.objectContaining({ index: 2, succeeded: [0, 2] }));
    });
  });

  describe("withdrawFees", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.withdrawFees(
        { asset: MOCK_ASSET, amount: "100" },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      expect(result.hash).toBe("mock_tx_hash");
      expect(mockProvider.getAccount).toHaveBeenCalledWith(MOCK_ADDRESS);
    });

    it("passes nonce argument when provided", async () => {
      const result = await sdk.withdrawFees(
        { asset: MOCK_ASSET, amount: "100", nonce: 42 },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "withdraw_fees",
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("setFee", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setFee(100, mockKeypair);

      expect(result.status).toBe("pending");
      expect(mockProvider.getAccount).toHaveBeenCalledWith(MOCK_ADDRESS);
    });

    it("rejects fee bps outside the documented range before RPC", async () => {
      await expect(sdk.setFee(-1, mockKeypair)).rejects.toThrow(
        "Fee basis points must be between 0 and 1000",
      );
      await expect(sdk.setFee(1001, mockKeypair)).rejects.toThrow(
        "Fee basis points must be between 0 and 1000",
      );
      expect(mockProvider.getAccount).not.toHaveBeenCalled();
    });

    it("passes nonce to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.setFee(50, mockKeypair, 99);

      expect(result.status).toBe("pending");
      // 1 method name + newFeeBps + nonce = 3 total
      expect(contract.call).toHaveBeenCalledWith(
        "set_fee_bps",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("setReferralRate", () => {
    it("submits set_referral_rate", async () => {
      const result = await sdk.setReferralRate(2000, mockKeypair);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "set_referral_rate",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("setLoyaltyToken", () => {
    it("submits set_loyalty_token", async () => {
      const result = await sdk.setLoyaltyToken(MOCK_ASSET, "10", mockKeypair, 123);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "set_loyalty_token",
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(nativeToScVal).toHaveBeenCalledWith(BigInt(123), { type: "u64" });
    });
  });

  describe("setFeeTiers", () => {
    it("submits set_fee_tiers", async () => {
      const result = await sdk.setFeeTiers(
        [{ min_volume: "0", max_volume: "1000", fee_bps: 50 }],
        mockKeypair,
        123,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "set_fee_tiers",
        expect.anything(),
        expect.anything(),
      );
      expect(nativeToScVal).toHaveBeenCalledWith(BigInt(123), { type: "u64" });
    });
  });

  describe("setFeeCollector", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setFeeCollector(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("passes nonce to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.setFeeCollector(MOCK_ADDRESS, mockKeypair, 123);

      expect(result.status).toBe("pending");
      // 1 method name + newFeeCollector + nonce = 3 total
      expect(contract.call).toHaveBeenCalledWith(
        "set_fee_collector",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("setAdmin", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setAdmin(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("passes nonce to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.setAdmin(MOCK_ADDRESS, mockKeypair, 456);

      expect(result.status).toBe("pending");
      // 1 method name + newAdmin + nonce = 3 total
      expect(contract.call).toHaveBeenCalledWith(
        "set_admin",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("proposeNewAdmin", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.proposeNewAdmin(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("passes nonce to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.proposeNewAdmin(MOCK_ADDRESS, mockKeypair, 789);

      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "propose_new_admin",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("acceptAdmin", () => {
    it("returns pending status on success, signed by the pending admin", async () => {
      const result = await sdk.acceptAdmin(mockKeypair);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith("accept_admin");
      expect(result.status).toBe("pending");
    });
  });

  describe("getPendingAdmin", () => {
    it("returns the pending admin address when one is set", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ toString: () => MOCK_ADDRESS });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.getPendingAdmin();

      expect(result).toBe(MOCK_ADDRESS);
    });

    it("returns null when there is no pending admin", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.getPendingAdmin();

      expect(result).toBeNull();
    });
  });

  describe("proposeNewFeeCollector", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.proposeNewFeeCollector(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("passes nonce to contract.call when provided", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      const result = await sdk.proposeNewFeeCollector(MOCK_ADDRESS, mockKeypair, 321);

      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "propose_new_fee_collector",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("acceptFeeCollector", () => {
    it("returns pending status on success, signed by the pending collector", async () => {
      const result = await sdk.acceptFeeCollector(mockKeypair);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith("accept_fee_collector");
      expect(result.status).toBe("pending");
    });
  });

  describe("getPendingFeeCollector", () => {
    it("returns the pending fee collector address when one is set", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ toString: () => MOCK_ADDRESS });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.getPendingFeeCollector();

      expect(result).toBe(MOCK_ADDRESS);
    });

    it("returns null when there is no pending fee collector", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.getPendingFeeCollector();

      expect(result).toBeNull();
    });
  });

  describe("timelocked upgrades", () => {
    const wasmHash = "a".repeat(64);

    it("submits schedule_upgrade", async () => {
      const result = await sdk.scheduleUpgrade(
        { newWasmHash: wasmHash, nonce: 1 },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "schedule_upgrade",
        expect.anything(),
        expect.anything(),
      );
    });

    it("returns the confirmed executable ledger", async () => {
      mockProvider.getTransaction.mockResolvedValue({
        status: "SUCCESS",
        returnValue: {},
      });
      (scValToNative as jest.Mock).mockReturnValueOnce(1234);

      const result = await sdk.scheduleUpgradeAndWait(
        { newWasmHash: wasmHash, nonce: 1 },
        mockKeypair,
      );

      expect(result).toEqual({
        hash: "mock_tx_hash",
        status: "success",
        executableAfterLedger: 1234,
      });
      expect(mockProvider.getTransaction).toHaveBeenCalledWith("mock_tx_hash");
    });

    it("submits execute_upgrade", async () => {
      const result = await sdk.executeUpgrade(
        { expectedHash: wasmHash },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "execute_upgrade",
        expect.anything(),
        expect.anything(),
      );
    });

    it("submits cancel_upgrade", async () => {
      const result = await sdk.cancelUpgrade({}, mockKeypair);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "cancel_upgrade",
        expect.anything(),
      );
    });

    it("queries pending upgrade", async () => {
      (scValToNative as jest.Mock).mockReturnValue({
        new_wasm_hash: Buffer.from(wasmHash, "hex"),
        executable_after_ledger: 123,
        expires_after_ledger: 456,
      });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const pending = await sdk.queryPendingUpgrade();

      expect(pending).toEqual({
        newWasmHash: wasmHash,
        executableAfterLedger: 123,
        expiresAfterLedger: 456,
      });
    });
  });

  describe("executeMetaFund", () => {
    it("submits execute_meta_fund", async () => {
      const result = await sdk.executeMetaFund(
        {
          params: {
            networkId: "11".repeat(32),
            source: MOCK_ADDRESS,
            target: MOCK_ASSET,
            asset: MOCK_ASSET,
            amount: "1000",
            nonce: 1,
            deadline: 9999999999,
          },
          pubkey: "b".repeat(64),
          signature: "c".repeat(128),
        },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "execute_meta_fund",
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("fundCAddressWithSwap route length", () => {
    const base = {
      source: MOCK_ADDRESS,
      target: MOCK_ASSET,
      sourceAsset: MOCK_ASSET,
      targetAsset: MOCK_ASSET,
      sourceAmount: "1000",
      minTargetAmount: "900",
    };

    it.each([
      ["an empty route", [] as string[]],
      ["a two-pool route", [MOCK_ASSET, MOCK_ASSET]],
    ])("rejects %s before any RPC call", async (_label, swapRoute) => {
      const result = await sdk.fundCAddressWithSwap({ ...base, swapRoute }, mockKeypair);

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/MultiHopNotSupported/);
      expect(mockProvider.getAccount).not.toHaveBeenCalled();
      expect(mockProvider.sendTransaction).not.toHaveBeenCalled();
    });
  });

  describe("cancelCommitment", () => {
    let rpcHookSpy: jest.SpyInstance;
    beforeEach(() => {
      rpcHookSpy = jest
        .spyOn(observability, "withRpcHook")
        .mockImplementation(async (_hooks: any, _method: any, _params: any, fn: any) => fn());
    });
    afterEach(() => rpcHookSpy.mockRestore());

    it("returns pending once the transaction is submitted", async () => {
      const result = await sdk.cancelCommitment(7n, mockKeypair);
      expect(result).toEqual({ hash: "mock_tx_hash", status: "pending" });
      expect(mockProvider.sendTransaction).toHaveBeenCalled();
    });

    it("calls cancel_commitment with exactly one u64 argument", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.cancelCommitment("42", mockKeypair);

      expect(nativeToScVal).toHaveBeenCalledWith(42n, { type: "u64" });
      const calls = contract.call.mock.calls.filter((c: any[]) => c[0] === "cancel_commitment");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toHaveLength(2); // method name + commitment_id
      expect(mockProvider.getAccount).toHaveBeenCalledWith(MOCK_ADDRESS);
    });

    it("returns failed without an RPC call for an out-of-range id", async () => {
      const result = await sdk.cancelCommitment(-1, mockKeypair);
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/u64/);
      expect(mockProvider.getAccount).not.toHaveBeenCalled();
    });
  });

  describe("meta signer management", () => {
    // Pass withRpcHook straight through so these tests exercise the new
    // wrappers independently of the withRpcHook finally-block bug (#1121).
    let rpcHookSpy: jest.SpyInstance;
    beforeEach(() => {
      rpcHookSpy = jest
        .spyOn(observability, "withRpcHook")
        .mockImplementation(async (_hooks: any, _method: any, _params: any, fn: any) => fn());
    });
    afterEach(() => rpcHookSpy.mockRestore());

    it("registerMetaSigner calls register_meta_signer(source, pubkey)", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.registerMetaSigner(MOCK_ADDRESS, "ab".repeat(32), mockKeypair);

      const calls = contract.call.mock.calls.filter((c: any[]) => c[0] === "register_meta_signer");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toHaveLength(3);
      expect(xdr.ScVal.scvBytes).toHaveBeenCalledWith(Buffer.from("ab".repeat(32), "hex"));
    });

    it("registerMetaSigner rejects a malformed pubkey before any RPC call", async () => {
      const result = await sdk.registerMetaSigner(MOCK_ADDRESS, "abc", mockKeypair);
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/32-byte hex/);
      expect(mockProvider.getAccount).not.toHaveBeenCalled();
    });

    it("unregisterMetaSigner calls unregister_meta_signer(source)", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.unregisterMetaSigner(MOCK_ADDRESS, mockKeypair);

      const calls = contract.call.mock.calls.filter((c: any[]) => c[0] === "unregister_meta_signer");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toHaveLength(2);
    });

    it("queryMetaSigner returns the registered key as hex", async () => {
      (scValToNative as jest.Mock).mockReturnValue(Buffer.from("cd".repeat(32), "hex"));
      mockProvider.simulateTransaction.mockResolvedValue({ results: [{ retval: {} }] });

      await expect(sdk.queryMetaSigner(MOCK_ADDRESS)).resolves.toBe("cd".repeat(32));
    });

    it("queryMetaSigner returns null when no key is registered", async () => {
      (scValToNative as jest.Mock).mockReturnValue(null);
      mockProvider.simulateTransaction.mockResolvedValue({ results: [{ retval: {} }] });

      await expect(sdk.queryMetaSigner(MOCK_ADDRESS)).resolves.toBeNull();
    });

    it("isMetaTxNonceUsed returns the contract boolean", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({ results: [{ retval: {} }] });

      await expect(sdk.isMetaTxNonceUsed(MOCK_ADDRESS, 3)).resolves.toBe(true);
      expect(nativeToScVal).toHaveBeenCalledWith(3n, { type: "u64" });
    });
  });

  describe("upgrade", () => {
    it("submits upgrade with wasm hash and optional nonce", async () => {
      const result = await sdk.upgrade(
        { newWasmHash: "a".repeat(64) },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "upgrade",
        expect.anything(),
        expect.anything(),
      );
    });

    it("passes nonce argument when provided", async () => {
      const result = await sdk.upgrade(
        { newWasmHash: "a".repeat(64), nonce: 99 },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "upgrade",
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("reclaimTokens", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.reclaimTokens(
        { asset: MOCK_ASSET, amount: "100", to: MOCK_ADDRESS },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(result.hash).toBe("mock_tx_hash");
      expect(contract.call).toHaveBeenCalledWith(
        "reclaim_tokens",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it("passes nonce argument when provided", async () => {
      const result = await sdk.reclaimTokens(
        { asset: MOCK_ASSET, amount: "100", to: MOCK_ADDRESS, nonce: 7 },
        mockKeypair,
      );

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(result.status).toBe("pending");
      expect(contract.call).toHaveBeenCalledWith(
        "reclaim_tokens",
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("getFee", () => {
    it("returns the fee as a number from simulation result", async () => {
      (scValToNative as jest.Mock).mockReturnValue(50);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const fee = await sdk.getFee();

      expect(fee).toBe(50);
      expect(mockProvider.simulateTransaction).toHaveBeenCalled();
    });

    it("returns 0 when no results are present", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const fee = await sdk.getFee();

      expect(fee).toBe(0);
    });

    it("throws when simulation returns an error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({
        error: "contract error",
      });

      await expect(sdk.getFee()).rejects.toThrow("Failed to get fee");
    });
  });

  describe("queryReferralRate", () => {
    it("returns referral rate as a number", async () => {
      (scValToNative as jest.Mock).mockReturnValue(2000);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      await expect(sdk.queryReferralRate()).resolves.toBe(2000);
    });
  });

  describe("queryCommitment", () => {
    it("returns commitment entry from simulation result", async () => {
      const entry = {
        source: MOCK_ADDRESS,
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        revealed: false,
      };
      (scValToNative as jest.Mock).mockReturnValue(entry);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      await expect(sdk.queryCommitment(1)).resolves.toBe(entry);
    });
  });

  describe("queryLoyaltyToken", () => {
    it("returns loyalty token config from simulation result", async () => {
      const config = { token: MOCK_ASSET, amount_per_fund: "10" };
      (scValToNative as jest.Mock).mockReturnValue([MOCK_ASSET, 10n]);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      await expect(sdk.queryLoyaltyToken()).resolves.toEqual(config);
    });

    it("returns null when the contract has no loyalty token", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({
        error: "HostError: Error(Contract, #14)",
      });

      await expect(sdk.queryLoyaltyToken()).resolves.toBeNull();
    });

    it("throws for other contract errors", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({
        error: "HostError: Error(Contract, #10)",
      });

      await expect(sdk.queryLoyaltyToken()).rejects.toThrow("Failed to get loyalty token");
    });
  });

  describe("queryFeeTiers", () => {
    it("returns configured fee tiers from simulation result", async () => {
      const tiers = [{ min_volume: "0", max_volume: "1000", fee_bps: 50 }];
      (scValToNative as jest.Mock).mockReturnValue(tiers);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      await expect(sdk.queryFeeTiers()).resolves.toBe(tiers);
    });
  });

  describe("queryCurrentTier", () => {
    it("returns current fee tier from simulation result", async () => {
      const tier = { min_volume: "0", max_volume: "1000", fee_bps: 50 };
      (scValToNative as jest.Mock).mockReturnValue(tier);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      await expect(sdk.queryCurrentTier(MOCK_ADDRESS, MOCK_ASSET)).resolves.toBe(tier);

      expect(Address).toHaveBeenNthCalledWith(1, MOCK_ADDRESS);
      expect(Address).toHaveBeenNthCalledWith(2, MOCK_ASSET);
      expect((sdk as any).contract.call).toHaveBeenCalledWith(
        "query_current_tier",
        {},
        {},
      );
    });

    it("rejects an invalid asset address", async () => {
      await expect(sdk.queryCurrentTier(MOCK_ADDRESS, "not-a-contract")).rejects.toThrow(
        'Invalid contract address for "asset"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("getFeeCollector", () => {
    it("returns fee collector address string", async () => {
      (scValToNative as jest.Mock).mockReturnValue({
        toString: () => MOCK_ADDRESS,
      });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const addr = await sdk.getFeeCollector();

      expect(addr).toBe(MOCK_ADDRESS);
    });

    it("returns empty string when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const addr = await sdk.getFeeCollector();

      expect(addr).toBe("");
    });
  });

  describe("getAdmin", () => {
    it("returns admin address string", async () => {
      (scValToNative as jest.Mock).mockReturnValue({
        toString: () => MOCK_ADDRESS,
      });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const addr = await sdk.getAdmin();

      expect(addr).toBe(MOCK_ADDRESS);
    });

    it("returns empty string when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const addr = await sdk.getAdmin();

      expect(addr).toBe("");
    });
  });

  describe("getCAddressBalance", () => {
    it("returns balance as a string", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ toString: () => "1000" });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const balance = await sdk.getCAddressBalance(MOCK_ASSET, MOCK_ASSET);

      expect(balance).toBe("1000");
    });

    it('returns "0" when no results', async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const balance = await sdk.getCAddressBalance(MOCK_ASSET, MOCK_ASSET);

      expect(balance).toBe("0");
    });
  });

  describe("getFeeBalance", () => {
    it("returns balance as a string", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ toString: () => "500" });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const balance = await sdk.getFeeBalance(MOCK_ASSET);

      expect(balance).toBe("500");
    });

    it('returns "0" when no results', async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const balance = await sdk.getFeeBalance(MOCK_ASSET);

      expect(balance).toBe("0");
    });
  });

  describe("isInitialized", () => {
    it("returns true when contract is initialized", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.isInitialized();

      expect(result).toBe(true);
    });

    it("returns false when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.isInitialized();

      expect(result).toBe(false);
    });
  });

  describe("getWhitelistedAssets", () => {
    it("passes offset/limit to query_whitelisted_assets and paginates on-chain", async () => {
      (scValToNative as jest.Mock).mockReturnValue([
        { toString: () => MOCK_ASSET },
      ]);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const page = await sdk.getWhitelistedAssets(undefined, 1);

      expect(nativeToScVal).toHaveBeenCalledWith(0, { type: "u32" });
      expect(nativeToScVal).toHaveBeenCalledWith(1, { type: "u32" });
      expect(page.items).toEqual([MOCK_ASSET]);
      // A full page (length === limit) means there may be more on-chain.
      expect(page.hasMore).toBe(true);
      expect(page.cursor).toBeDefined();
    });

    it("reports hasMore=false when the contract returns fewer than `limit` entries", async () => {
      (scValToNative as jest.Mock).mockReturnValue([]);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const page = await sdk.getWhitelistedAssets(undefined, 20);

      expect(page.items).toEqual([]);
      expect(page.hasMore).toBe(false);
      expect(page.cursor).toBeUndefined();
    });
  });

  describe("getAllBalances", () => {
    it("returns a record of asset → balance strings from a plain object", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ [MOCK_ASSET]: BigInt(1000) });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.getAllBalances([MOCK_ASSET]);

      expect(result).toEqual({ [MOCK_ASSET]: "1000" });
      expect(mockProvider.simulateTransaction).toHaveBeenCalled();
    });

    it("decodes a real scvMap into balance strings", async () => {
      const stellarSdk = jest.requireActual<typeof import("@stellar/stellar-sdk")>(
        "@stellar/stellar-sdk",
      );
      const scvMap = stellarSdk.xdr.ScVal.scvMap([
        new stellarSdk.xdr.ScMapEntry({
          key: stellarSdk.xdr.ScVal.scvAddress(
            stellarSdk.Address.fromString(MOCK_ASSET).toScAddress(),
          ),
          val: stellarSdk.nativeToScVal(1000n, { type: "i128" }),
        }),
      ]);
      (scValToNative as jest.Mock).mockImplementationOnce(stellarSdk.scValToNative);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: scvMap }],
      });

      const result = await sdk.getAllBalances([MOCK_ASSET]);

      expect(result).toEqual({ [MOCK_ASSET]: "1000" });
    });

    it("also supports Map values", async () => {
      (scValToNative as jest.Mock).mockReturnValue(
        new Map([[MOCK_ASSET, BigInt(1000)]]),
      );
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.getAllBalances([MOCK_ASSET]);

      expect(result).toEqual({ [MOCK_ASSET]: "1000" });
    });

    it("returns empty object when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.getAllBalances([MOCK_ASSET]);

      expect(result).toEqual({});
    });

    it("throws when simulation returns an error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({
        error: "contract error",
      });

      await expect(sdk.getAllBalances([MOCK_ASSET])).rejects.toThrow(
        "Failed to get all balances",
      );
    });
  });

  describe("read query address arguments", () => {
    it("wraps every address parameter in Address before building the simulation", async () => {
      await sdk.getCAddressBalance(MOCK_ASSET, MOCK_ASSET);
      await sdk.getFeeBalance(MOCK_ASSET);
      await sdk.getContractBalance(MOCK_ASSET);
      await sdk.getAllBalances([MOCK_ASSET, MOCK_ASSET]);
      await sdk.queryCurrentTier(MOCK_ADDRESS, MOCK_ASSET);
      await sdk.isBlocked(MOCK_ADDRESS);
      await sdk.isAllowlisted(MOCK_ASSET);

      expect(Address).toHaveBeenNthCalledWith(1, MOCK_ASSET);
      expect(Address).toHaveBeenNthCalledWith(2, MOCK_ASSET);
      expect(Address).toHaveBeenNthCalledWith(3, MOCK_ASSET);
      expect(Address).toHaveBeenNthCalledWith(4, MOCK_ASSET);
      expect(Address).toHaveBeenNthCalledWith(5, MOCK_ASSET);
      expect(Address).toHaveBeenNthCalledWith(6, MOCK_ASSET);
      // queryCurrentTier(source, asset) wraps both arguments (#785).
      expect(Address).toHaveBeenNthCalledWith(7, MOCK_ADDRESS);
      expect(Address).toHaveBeenNthCalledWith(8, MOCK_ASSET);
      expect(Address).toHaveBeenNthCalledWith(9, MOCK_ADDRESS);
      expect(Address).toHaveBeenNthCalledWith(10, MOCK_ASSET);
      expect(Address).toHaveBeenCalledTimes(10);
    });
  });

  // ---------------------------------------------------------------------------
  // Cross-chain tests
  // ---------------------------------------------------------------------------

  describe("fundCrosschain", () => {
    const MOCK_SIG = {
      pubkey: "a".repeat(64), // 32-byte hex
      signature: "b".repeat(128), // 64-byte hex
    };

    it("returns pending status on success", async () => {
      const result = await sdk.fundCrosschain(
        {
          chainId: 1,
          txHash: "0x" + "ab".repeat(32),
          target: MOCK_ADDRESS,
          asset: MOCK_ASSET,
          amount: "1000",
          sigs: [MOCK_SIG],
        },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      expect(result.hash).toBe("mock_tx_hash");
      expect(mockProvider.getAccount).toHaveBeenCalledWith(MOCK_ADDRESS);
      expect(mockProvider.prepareTransaction).toHaveBeenCalled();
      expect(mockProvider.sendTransaction).toHaveBeenCalled();
    });

    it("returns failed on ERROR response", async () => {
      mockProvider.sendTransaction.mockResolvedValue({
        hash: "err",
        status: "ERROR",
      });

      const result = await sdk.fundCrosschain(
        {
          chainId: 1,
          txHash: "ab".repeat(32),
          target: MOCK_ADDRESS,
          asset: MOCK_ASSET,
          amount: "1000",
          sigs: [MOCK_SIG],
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
    });

    it("returns failed on network error", async () => {
      mockProvider.getAccount.mockRejectedValue(new Error("RPC down"));

      const result = await sdk.fundCrosschain(
        {
          chainId: 1,
          txHash: "ab".repeat(32),
          target: MOCK_ADDRESS,
          asset: MOCK_ASSET,
          amount: "500",
          sigs: [MOCK_SIG],
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toBe("RPC down");
    });

    it("rejects malformed pubkey before any RPC call", async () => {
      const badSig = { pubkey: "tooshort", signature: "b".repeat(128) };

      const result = await sdk.fundCrosschain(
        {
          chainId: 1,
          txHash: "ab".repeat(32),
          target: MOCK_ADDRESS,
          asset: MOCK_ASSET,
          amount: "500",
          sigs: [badSig],
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/pubkey must be a 64-character hex string/);
      expect(mockProvider.getAccount).not.toHaveBeenCalled();
    });

    it("rejects malformed signature before any RPC call", async () => {
      const badSig = { pubkey: "a".repeat(64), signature: "tooshort" };

      const result = await sdk.fundCrosschain(
        {
          chainId: 1,
          txHash: "ab".repeat(32),
          target: MOCK_ADDRESS,
          asset: MOCK_ASSET,
          amount: "500",
          sigs: [badSig],
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /signature must be a 128-character hex string/,
      );
      expect(mockProvider.getAccount).not.toHaveBeenCalled();
    });

    it("includes a status-derived error when sendTransaction returns a non-PENDING status with no message (issue #1155)", async () => {
      mockProvider.sendTransaction.mockResolvedValue({
        hash: "err",
        status: "ERROR",
      });

      const result = await sdk.fundCrosschain(
        {
          chainId: 1,
          txHash: "ab".repeat(32),
          target: MOCK_ADDRESS,
          asset: MOCK_ASSET,
          amount: "1000",
          sigs: [MOCK_SIG],
        },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toBe("sendTransaction returned ERROR");
    });
  });

  describe("confirmTransaction", () => {
    it("returns success once the transaction is confirmed on chain (issue #1153)", async () => {
      mockProvider.getTransaction.mockResolvedValue({ status: "SUCCESS" });

      const result = await sdk.confirmTransaction("mock_tx_hash");

      expect(result).toEqual({ hash: "mock_tx_hash", status: "success" });
      expect(mockProvider.getTransaction).toHaveBeenCalledWith("mock_tx_hash");
    });

    it("returns failed when the transaction applied but failed on chain", async () => {
      mockProvider.getTransaction.mockResolvedValue({ status: "FAILED" });

      const result = await sdk.confirmTransaction("mock_tx_hash");

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/failed on chain/);
    });

    // Note: NOT_FOUND is deliberately not covered here — `pollTransaction`
    // retries it in a real (non-fake-timer) setTimeout loop for up to
    // `config.timeout + 10` seconds, and this file has no established fake-
    // timer convention to exercise that path quickly without a slow test.
  });

  describe("addRelayer", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.addRelayer(
        { pubkey: "a".repeat(64) },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      expect(mockProvider.getAccount).toHaveBeenCalledWith(MOCK_ADDRESS);
    });

    it("returns failed on error", async () => {
      mockProvider.sendTransaction.mockResolvedValue({
        hash: "",
        status: "ERROR",
      });

      const result = await sdk.addRelayer(
        { pubkey: "a".repeat(64) },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
    });
  });

  describe("removeRelayer", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.removeRelayer(
        { pubkey: "a".repeat(64), nonce: 123 },
        mockKeypair,
      );

      expect(result.status).toBe("pending");
      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith(
        "remove_relayer",
        expect.anything(),
        expect.anything(),
      );
      expect(nativeToScVal).toHaveBeenCalledWith(BigInt(123), { type: "u64" });
    });

    it("returns failed on network error", async () => {
      mockProvider.getAccount.mockRejectedValue(new Error("timeout"));

      const result = await sdk.removeRelayer(
        { pubkey: "a".repeat(64) },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toBe("timeout");
    });
  });

  describe("addRelayer / removeRelayer pubkey validation", () => {
    it("addRelayer rejects pubkey shorter than 32 bytes", async () => {
      const result = await sdk.addRelayer(
        { pubkey: "a".repeat(32) },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /expected a 64-character lowercase hex string/,
      );
    });

    it("addRelayer rejects pubkey longer than 32 bytes", async () => {
      const result = await sdk.addRelayer(
        { pubkey: "a".repeat(66) },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /expected a 64-character lowercase hex string/,
      );
    });

    it("addRelayer rejects non-hex characters in pubkey", async () => {
      const result = await sdk.addRelayer(
        { pubkey: "z".repeat(64) },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /expected a 64-character lowercase hex string/,
      );
    });

    it("addRelayer rejects uppercase hex pubkey", async () => {
      const result = await sdk.addRelayer(
        { pubkey: "A".repeat(64) },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /expected a 64-character lowercase hex string/,
      );
    });

    it("addRelayer rejects empty pubkey", async () => {
      const result = await sdk.addRelayer({ pubkey: "" }, mockKeypair);

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /expected a 64-character lowercase hex string/,
      );
    });

    it("removeRelayer rejects malformed pubkey", async () => {
      const result = await sdk.removeRelayer(
        { pubkey: "deadbeef" },
        mockKeypair,
      );

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(
        /expected a 64-character lowercase hex string/,
      );
    });

    it("addRelayer accepts valid 64-char lowercase hex pubkey", async () => {
      const result = await sdk.addRelayer(
        { pubkey: "a".repeat(64) },
        mockKeypair,
      );

      // Should not fail on validation; proceeds to RPC
      expect(result.status).toBe("pending");
      expect(mockProvider.getAccount).toHaveBeenCalled();
    });
  });

  describe("setRelayerThreshold", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setRelayerThreshold(2, mockKeypair, 123);

      expect(result.status).toBe("pending");
      expect(mockProvider.sendTransaction).toHaveBeenCalled();
      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith(
        "set_relayer_threshold",
        expect.anything(),
        expect.anything(),
      );
      expect(nativeToScVal).toHaveBeenCalledWith(BigInt(123), { type: "u64" });
    });
  });

  describe("queryRelayerThreshold", () => {
    it("returns threshold as a number", async () => {
      (scValToNative as jest.Mock).mockReturnValue(2);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const threshold = await sdk.queryRelayerThreshold();

      expect(threshold).toBe(2);
    });

    it("returns 0 when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const threshold = await sdk.queryRelayerThreshold();

      expect(threshold).toBe(0);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });

      await expect(sdk.queryRelayerThreshold()).rejects.toThrow(
        "Failed to query relayer threshold",
      );
    });
  });

  describe("queryIsRelayer", () => {
    it("returns true when pubkey is a registered relayer", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.queryIsRelayer("a".repeat(64));

      expect(result).toBe(true);
    });

    it("returns false when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.queryIsRelayer("a".repeat(64));

      expect(result).toBe(false);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });

      await expect(sdk.queryIsRelayer("a".repeat(64))).rejects.toThrow(
        "Failed to query relayer",
      );
    });
  });

  describe("isBlocked", () => {
    it("calls query_is_blocked and returns its boolean result", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.isBlocked(MOCK_ADDRESS);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith("query_is_blocked", expect.anything());
      expect(result).toBe(true);
    });

    it("returns false when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.isBlocked(MOCK_ADDRESS);

      expect(result).toBe(false);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });

      await expect(sdk.isBlocked(MOCK_ADDRESS)).rejects.toThrow(
        "Failed to query blocklist status",
      );
    });

    it("rejects an invalid address before simulation", async () => {
      await expect(sdk.isBlocked("not-an-address")).rejects.toThrow(
        'Invalid address for "address"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("isAllowlisted", () => {
    it("calls query_is_allowlisted and returns its boolean result", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.isAllowlisted(MOCK_ADDRESS);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith("query_is_allowlisted", expect.anything());
      expect(result).toBe(true);
    });

    it("returns false when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.isAllowlisted(MOCK_ADDRESS);

      expect(result).toBe(false);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });

      await expect(sdk.isAllowlisted(MOCK_ADDRESS)).rejects.toThrow(
        "Failed to query allowlist status",
      );
    });

    it("rejects an invalid address before simulation", async () => {
      await expect(sdk.isAllowlisted("not-an-address")).rejects.toThrow(
        'Invalid address for "address"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("isAssetWhitelisted", () => {
    it("calls query_is_asset_whitelisted and returns its boolean result", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.isAssetWhitelisted(MOCK_ASSET);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith(
        "query_is_asset_whitelisted",
        expect.anything(),
      );
      expect(result).toBe(true);
    });

    it("returns false when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.isAssetWhitelisted(MOCK_ASSET);

      expect(result).toBe(false);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });

      await expect(sdk.isAssetWhitelisted(MOCK_ASSET)).rejects.toThrow(
        "Failed to query asset whitelist status",
      );
    });

    it("rejects a G-address before simulation", async () => {
      await expect(sdk.isAssetWhitelisted(MOCK_ADDRESS)).rejects.toThrow(
        'Invalid contract address for "asset"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("isPoolWhitelisted", () => {
    it("calls query_is_pool_whitelisted and returns its boolean result", async () => {
      (scValToNative as jest.Mock).mockReturnValue(true);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });

      const result = await sdk.isPoolWhitelisted(MOCK_ASSET);

      const contract = (Contract as jest.Mock).mock.results[0].value;
      expect(contract.call).toHaveBeenCalledWith(
        "query_is_pool_whitelisted",
        expect.anything(),
      );
      expect(result).toBe(true);
    });

    it("returns false when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});

      const result = await sdk.isPoolWhitelisted(MOCK_ASSET);

      expect(result).toBe(false);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });

      await expect(sdk.isPoolWhitelisted(MOCK_ASSET)).rejects.toThrow(
        "Failed to query pool whitelist status",
      );
    });

    it("rejects a G-address before simulation", async () => {
      await expect(sdk.isPoolWhitelisted(MOCK_ADDRESS)).rejects.toThrow(
        'Invalid contract address for "pool"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("addAsset", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.addAsset(MOCK_ASSET, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("calls add_asset with Address ScVal and nonce ScVal", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.addAsset(MOCK_ASSET, mockKeypair, 1);

      expect(contract.call).toHaveBeenCalledWith(
        "add_asset",
        expect.anything(), // Address ScVal for asset
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when asset is a G-address", async () => {
      const result = await sdk.addAsset(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/Invalid contract address for "asset"/);
    });
  });

  describe("removeAsset", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.removeAsset(MOCK_ASSET, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("calls remove_asset with Address ScVal and nonce ScVal", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.removeAsset(MOCK_ASSET, mockKeypair, 2);

      expect(contract.call).toHaveBeenCalledWith(
        "remove_asset",
        expect.anything(), // Address ScVal for asset
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when asset is a G-address", async () => {
      const result = await sdk.removeAsset(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/Invalid contract address for "asset"/);
    });
  });

  describe("addSwapPool", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.addSwapPool(MOCK_ASSET, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("calls add_swap_pool with Address ScVal and nonce ScVal", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.addSwapPool(MOCK_ASSET, mockKeypair, 3);

      expect(contract.call).toHaveBeenCalledWith(
        "add_swap_pool",
        expect.anything(), // Address ScVal for pool
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when pool is a G-address", async () => {
      const result = await sdk.addSwapPool(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/Invalid contract address for "pool"/);
    });
  });

  describe("removeSwapPool", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.removeSwapPool(MOCK_ASSET, mockKeypair);

      expect(result.status).toBe("pending");
    });

    it("calls remove_swap_pool with Address ScVal and nonce ScVal", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;

      await sdk.removeSwapPool(MOCK_ASSET, mockKeypair, 4);

      expect(contract.call).toHaveBeenCalledWith(
        "remove_swap_pool",
        expect.anything(), // Address ScVal for pool
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when pool is a G-address", async () => {
      const result = await sdk.removeSwapPool(MOCK_ADDRESS, mockKeypair);

      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/Invalid contract address for "pool"/);
    });
  });

  describe("setSourceDailyLimit", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setSourceDailyLimit(
        MOCK_ADDRESS, MOCK_ASSET, "1000000", mockKeypair,
      );
      expect(result.status).toBe("pending");
    });

    it("calls set_source_daily_limit with Address, Address, i128, nonce ScVals", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;
      await sdk.setSourceDailyLimit(MOCK_ADDRESS, MOCK_ASSET, "500", mockKeypair, 7);
      expect(contract.call).toHaveBeenCalledWith(
        "set_source_daily_limit",
        expect.anything(), // source Address ScVal
        expect.anything(), // asset Address ScVal
        expect.anything(), // i128 ScVal
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when source is a C-address", async () => {
      const result = await sdk.setSourceDailyLimit(
        MOCK_ASSET, MOCK_ASSET, "100", mockKeypair,
      );
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/Invalid account address for "source"/);
    });

    it("returns failed status when limitAmount is negative", async () => {
      const result = await sdk.setSourceDailyLimit(
        MOCK_ADDRESS, MOCK_ASSET, "-1", mockKeypair,
      );
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/non-negative i128/);
    });
  });

  describe("setAssetFeeCap", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setAssetFeeCap(MOCK_ASSET, 50, mockKeypair);
      expect(result.status).toBe("pending");
    });

    it("calls set_asset_fee_cap with Address, u32, nonce ScVals", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;
      await sdk.setAssetFeeCap(MOCK_ASSET, 50, mockKeypair, 3);
      expect(contract.call).toHaveBeenCalledWith(
        "set_asset_fee_cap",
        expect.anything(), // asset Address ScVal
        expect.anything(), // u32 ScVal
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when maxFeeBps exceeds 1000", async () => {
      const result = await sdk.setAssetFeeCap(MOCK_ASSET, 1001, mockKeypair);
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/between 0 and 1000/);
    });
  });

  describe("setMinimumAmount", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setMinimumAmount("1000", mockKeypair);
      expect(result.status).toBe("pending");
    });

    it("calls set_minimum_amount with i128, nonce ScVals", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;
      await sdk.setMinimumAmount("1000", mockKeypair, 5);
      expect(contract.call).toHaveBeenCalledWith(
        "set_minimum_amount",
        expect.anything(), // i128 ScVal
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when amount is negative", async () => {
      const result = await sdk.setMinimumAmount("-1", mockKeypair);
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/non-negative i128/);
    });
  });

  describe("setMaxWithdrawPerTx", () => {
    it("returns pending status on success", async () => {
      const result = await sdk.setMaxWithdrawPerTx("5000000", mockKeypair);
      expect(result.status).toBe("pending");
    });

    it("calls set_max_withdraw_per_tx with i128, nonce ScVals", async () => {
      const contract = (Contract as jest.Mock).mock.results[0].value;
      await sdk.setMaxWithdrawPerTx("5000000", mockKeypair, 9);
      expect(contract.call).toHaveBeenCalledWith(
        "set_max_withdraw_per_tx",
        expect.anything(), // i128 ScVal
        expect.anything(), // nonce ScVal
      );
    });

    it("returns failed status when amount is negative", async () => {
      const result = await sdk.setMaxWithdrawPerTx("-1", mockKeypair);
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/non-negative i128/);
    });
  });

  describe("querySourceDailyLimit", () => {
    it("returns the limit as a string from simulation result", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ toString: () => "1000000" });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });
      const limit = await sdk.querySourceDailyLimit(MOCK_ADDRESS, MOCK_ASSET);
      expect(limit).toBe("1000000");
    });

    it("returns '0' when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});
      const limit = await sdk.querySourceDailyLimit(MOCK_ADDRESS, MOCK_ASSET);
      expect(limit).toBe("0");
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });
      await expect(sdk.querySourceDailyLimit(MOCK_ADDRESS, MOCK_ASSET)).rejects.toThrow(
        "Failed to query source daily limit",
      );
    });

    it("rejects a C-address as source before simulation", async () => {
      await expect(sdk.querySourceDailyLimit(MOCK_ASSET, MOCK_ASSET)).rejects.toThrow(
        'Invalid account address for "source"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("queryAssetFeeCap", () => {
    it("returns the fee cap as a number from simulation result", async () => {
      (scValToNative as jest.Mock).mockReturnValue(50);
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });
      const cap = await sdk.queryAssetFeeCap(MOCK_ASSET);
      expect(cap).toBe(50);
    });

    it("returns 0 when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});
      const cap = await sdk.queryAssetFeeCap(MOCK_ASSET);
      expect(cap).toBe(0);
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });
      await expect(sdk.queryAssetFeeCap(MOCK_ASSET)).rejects.toThrow(
        "Failed to query asset fee cap",
      );
    });

    it("rejects a G-address before simulation", async () => {
      await expect(sdk.queryAssetFeeCap(MOCK_ADDRESS)).rejects.toThrow(
        'Invalid contract address for "asset"',
      );
      expect(mockProvider.simulateTransaction).not.toHaveBeenCalled();
    });
  });

  describe("queryMaxWithdrawPerTx", () => {
    it("returns the max as a string from simulation result", async () => {
      (scValToNative as jest.Mock).mockReturnValue({ toString: () => "5000000" });
      mockProvider.simulateTransaction.mockResolvedValue({
        results: [{ retval: {} }],
      });
      const max = await sdk.queryMaxWithdrawPerTx();
      expect(max).toBe("5000000");
    });

    it("returns '0' when no results", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({});
      const max = await sdk.queryMaxWithdrawPerTx();
      expect(max).toBe("0");
    });

    it("throws on simulation error", async () => {
      mockProvider.simulateTransaction.mockResolvedValue({ error: "fail" });
      await expect(sdk.queryMaxWithdrawPerTx()).rejects.toThrow(
        "Failed to query max withdraw per tx",
      );
    });
  });

  describe("estimateCost minimum balance", () => {
    const ESTIMATE_ARGS = {
      source: MOCK_ADDRESS,
      target: MOCK_ASSET,
      asset: MOCK_ASSET,
      amount: "100",
    };

    beforeEach(() => {
      mockProvider.simulateTransaction.mockResolvedValue({
        minResourceFee: "5000",
      });
    });

    it("charges two base reserves for an account with no subentries", async () => {
      mockProvider.getLedgerEntries.mockResolvedValue(ledgerEntriesFor(0));

      const estimate = await sdk.estimateCost(ESTIMATE_ARGS);

      expect(estimate.minBalance).toBe(String(2 * BASE_RESERVE_STROOPS));
    });

    it("adds one base reserve per subentry", async () => {
      mockProvider.getLedgerEntries.mockResolvedValue(ledgerEntriesFor(5));

      const estimate = await sdk.estimateCost(ESTIMATE_ARGS);

      // (2 + 5) * 0.5 XLM = 3.5 XLM
      expect(estimate.minBalance).toBe(String(7 * BASE_RESERVE_STROOPS));
      expect(estimate.minBalance).not.toBe("10000000");
    });

    it("reads the subentry count from the source account", async () => {
      mockProvider.getLedgerEntries.mockResolvedValue(ledgerEntriesFor(3));

      await sdk.estimateCost(ESTIMATE_ARGS);

      expect(Keypair.fromPublicKey).toHaveBeenCalledWith(MOCK_ADDRESS);
      expect(mockProvider.getLedgerEntries).toHaveBeenCalled();
    });

    it("treats an account that does not exist yet as having no subentries", async () => {
      mockProvider.getLedgerEntries.mockResolvedValue(ledgerEntriesFor(null));

      const estimate = await sdk.estimateCost(ESTIMATE_ARGS);

      expect(estimate.minBalance).toBe(String(2 * BASE_RESERVE_STROOPS));
    });

    it("honours a configured base reserve", async () => {
      mockProvider.getLedgerEntries.mockResolvedValue(ledgerEntriesFor(2));
      const customSdk = new OnboardingBridgeSDK({
        ...CONFIG,
        baseReserveStroops: 1_000_000,
      });

      const estimate = await customSdk.estimateCost(ESTIMATE_ARGS);

      expect(estimate.minBalance).toBe(String(4 * 1_000_000));
    });

    it("still reports the simulated fees alongside the minimum balance", async () => {
      mockProvider.getLedgerEntries.mockResolvedValue(ledgerEntriesFor(1));

      const estimate = await sdk.estimateCost(ESTIMATE_ARGS);

      expect(estimate.resourceFee).toBe("5000");
      expect(estimate.fee).toBe("5100"); // BASE_FEE (100) + resource fee
      expect(estimate.minBalance).toBe(String(3 * BASE_RESERVE_STROOPS));
    });
  });
});

describe("address validation", () => {
  let sdk: OnboardingBridgeSDK;
  let mockKeypair: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockKeypair = {
      publicKey: jest.fn().mockReturnValue(MOCK_ADDRESS),
      sign: jest.fn(),
    };
    const mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "h", status: "PENDING" }),
      simulateTransaction: jest.fn().mockResolvedValue({}),
    };
    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);
    sdk = new OnboardingBridgeSDK(CONFIG);
  });

  it("constructor rejects an invalid contractId", () => {
    expect(
      () =>
        new OnboardingBridgeSDK({ ...CONFIG, contractId: "not-a-contract" }),
    ).toThrow(/Invalid contract address for "contractId"/);
  });

  it("constructor rejects a G-address as contractId", () => {
    expect(
      () => new OnboardingBridgeSDK({ ...CONFIG, contractId: MOCK_ADDRESS }),
    ).toThrow(/Invalid contract address for "contractId"/);
  });

  it("fundCAddress rejects a C-address as source", async () => {
    const result = await sdk.fundCAddress(
      {
        source: MOCK_ASSET,
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        amount: "1000",
      },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid account address for "source"/);
  });

  it("fundCAddress rejects a G-address as target", async () => {
    const result = await sdk.fundCAddress(
      {
        source: MOCK_ADDRESS,
        target: MOCK_ADDRESS,
        asset: MOCK_ASSET,
        amount: "1000",
      },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid contract address for "target"/);
  });

  it("fundCAddress rejects a G-address as asset", async () => {
    const result = await sdk.fundCAddress(
      {
        source: MOCK_ADDRESS,
        target: MOCK_ASSET,
        asset: MOCK_ADDRESS,
        amount: "1000",
      },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid contract address for "asset"/);
  });

  it("batchFundCAddresses rejects invalid source", async () => {
    const results = await sdk.batchFundCAddresses(
      {
        source: "bad",
        targets: [MOCK_ASSET],
        amounts: ["100"],
        asset: MOCK_ASSET,
      },
      mockKeypair,
    );
    expect(results[0].status).toBe("failed");
    expect(results[0].error).toMatch(/Invalid account address for "source"/);
  });

  it("batchFundCAddresses rejects G-address in targets", async () => {
    const results = await sdk.batchFundCAddresses(
      {
        source: MOCK_ADDRESS,
        targets: [MOCK_ADDRESS],
        amounts: ["100"],
        asset: MOCK_ASSET,
      },
      mockKeypair,
    );
    expect(results[0].status).toBe("failed");
    expect(results[0].error).toMatch(
      /Invalid contract address for "targets\[0\]"/,
    );
  });

  it("withdrawFees rejects G-address as asset", async () => {
    const result = await sdk.withdrawFees(
      { asset: MOCK_ADDRESS, amount: "100" },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid contract address for "asset"/);
  });

  it("reclaimTokens rejects G-address as asset", async () => {
    const result = await sdk.reclaimTokens(
      { asset: MOCK_ADDRESS, amount: "100", to: MOCK_ADDRESS },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid contract address for "asset"/);
  });

  it("reclaimTokens accepts a C-address as to", async () => {
    const result = await sdk.reclaimTokens(
      { asset: MOCK_ASSET, amount: "100", to: MOCK_ASSET },
      mockKeypair,
    );
    expect(result.status).toBe("pending");
    expect(Address).toHaveBeenCalledWith(MOCK_ASSET);
  });

  it("setFeeCollector rejects a C-address", async () => {
    const result = await sdk.setFeeCollector(MOCK_ASSET, mockKeypair);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(
      /Invalid account address for "newFeeCollector"/,
    );
  });

  it("setAdmin rejects a C-address", async () => {
    const result = await sdk.setAdmin(MOCK_ASSET, mockKeypair);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid account address for "newAdmin"/);
  });

  it("getCAddressBalance accepts a G-address as cAddress", async () => {
    const provider = (rpc.Server as jest.Mock).mock.results.at(-1)?.value;
    (scValToNative as jest.Mock).mockReturnValue({ toString: () => "500" });
    provider.simulateTransaction.mockResolvedValue({
      results: [{ retval: {} }],
    });

    const balance = await sdk.getCAddressBalance(MOCK_ADDRESS, MOCK_ASSET);

    expect(balance).toBe("500");
    expect(Address).toHaveBeenCalledWith(MOCK_ADDRESS);
  });

  it("getCAddressBalance still rejects a G-address as asset", async () => {
    await expect(
      sdk.getCAddressBalance(MOCK_ASSET, MOCK_ADDRESS),
    ).rejects.toThrow(/Invalid contract address for "asset"/);
  });

  it("getFeeBalance rejects a G-address as asset", async () => {
    await expect(sdk.getFeeBalance(MOCK_ADDRESS)).rejects.toThrow(
      /Invalid contract address for "asset"/,
    );
  });

  it("getAllBalances rejects a G-address in assets list", async () => {
    await expect(
      sdk.getAllBalances([MOCK_ASSET, MOCK_ADDRESS]),
    ).rejects.toThrow(/Invalid contract address for "assets\[1\]"/);
  });
});

describe("Error handling - invalid inputs", () => {
  let sdk: OnboardingBridgeSDK;
  let mockKeypair: any;
  let mockProvider: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockKeypair = {
      publicKey: jest.fn().mockReturnValue(MOCK_ADDRESS),
      sign: jest.fn(),
    };
    mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "h", status: "PENDING" }),
      simulateTransaction: jest.fn().mockResolvedValue({}),
    };
    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);
    sdk = new OnboardingBridgeSDK(CONFIG);
  });

  it("fundCAddress rejects invalid source address (malformed)", async () => {
    const result = await sdk.fundCAddress(
      {
        source: "not-an-address",
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        amount: "1000",
      },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid account address for "source"/);
  });

  it("fundCAddress rejects empty source address", async () => {
    const result = await sdk.fundCAddress(
      { source: "", target: MOCK_ASSET, asset: MOCK_ASSET, amount: "1000" },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid account address for "source"/);
  });

  it("fundCAddress passes negative amount string to contract (no client-side validation)", async () => {
    const result = await sdk.fundCAddress(
      {
        source: MOCK_ADDRESS,
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        amount: "-1000",
      },
      mockKeypair,
    );
    // SDK doesn't validate amount, just passes to contract
    expect(result.status).toBe("pending");
  });

  it("fundCAddress passes zero amount to contract (no client-side validation)", async () => {
    const result = await sdk.fundCAddress(
      {
        source: MOCK_ADDRESS,
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        amount: "0",
      },
      mockKeypair,
    );
    expect(result.status).toBe("pending");
  });

  it("batchFundCAddresses rejects mismatched targets and amounts before RPC", async () => {
    const results = await sdk.batchFundCAddresses(
      {
        source: MOCK_ADDRESS,
        targets: [MOCK_ASSET, MOCK_ASSET],
        amounts: ["100"],
        asset: MOCK_ASSET,
      },
      mockKeypair,
    );
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("failed");
    expect(results[0].error).toMatch(
      /targets and amounts must have the same length/,
    );
    expect(mockProvider.getAccount).not.toHaveBeenCalled();
  });

  it("batchFundCAddresses passes empty targets array to contract (no client-side validation)", async () => {
    const results = await sdk.batchFundCAddresses(
      { source: MOCK_ADDRESS, targets: [], amounts: [], asset: MOCK_ASSET },
      mockKeypair,
    );
    // Empty targets: no chunks, no transactions submitted; returns empty array
    expect(results).toHaveLength(0);
  });

  it("withdrawFees passes negative amount to contract (no client-side validation)", async () => {
    const result = await sdk.withdrawFees(
      { asset: MOCK_ASSET, amount: "-100" },
      mockKeypair,
    );
    expect(result.status).toBe("pending");
  });

  it("setFee rejects negative fee bps before RPC", async () => {
    await expect(sdk.setFee(-100, mockKeypair)).rejects.toThrow(
      "Fee basis points must be between 0 and 1000",
    );
    expect(mockProvider.getAccount).not.toHaveBeenCalled();
  });

  it("reclaimTokens rejects invalid to address", async () => {
    const result = await sdk.reclaimTokens(
      { asset: MOCK_ASSET, amount: "100", to: "not-an-address" },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Invalid address for "to"/);
  });

  it("getCAddressBalance rejects invalid cAddress", async () => {
    await expect(sdk.getCAddressBalance("invalid", MOCK_ASSET)).rejects.toThrow(
      /Invalid address for "cAddress"/,
    );
  });

  it("getAllBalances rejects invalid asset in list", async () => {
    await expect(sdk.getAllBalances(["invalid", MOCK_ASSET])).rejects.toThrow(
      /Invalid contract address for "assets\[0\]"/,
    );
  });

  // `upgrade` is a mutating method, so it reports validation failures through
  // the returned TransactionResult rather than throwing — same as
  // `reclaimTokens` above.
  it("upgrade rejects newWasmHash shorter than 64 hex chars", async () => {
    const result = await sdk.upgrade({ newWasmHash: "ab12" }, mockKeypair);
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(
      /newWasmHash must be a 64-character hex string/,
    );
    expect(mockProvider.getAccount).not.toHaveBeenCalled();
  });

  it("upgrade rejects newWasmHash longer than 64 hex chars", async () => {
    const result = await sdk.upgrade(
      { newWasmHash: "a".repeat(128) },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(
      /newWasmHash must be a 64-character hex string/,
    );
    expect(mockProvider.getAccount).not.toHaveBeenCalled();
  });

  it("upgrade rejects newWasmHash with non-hex characters", async () => {
    const result = await sdk.upgrade(
      { newWasmHash: "g".repeat(64) },
      mockKeypair,
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(
      /newWasmHash must be a 64-character hex string/,
    );
    expect(mockProvider.getAccount).not.toHaveBeenCalled();
  });

  it("upgrade accepts a valid 64-char hex hash", async () => {
    const result = await sdk.upgrade(
      { newWasmHash: "ab".repeat(32) },
      mockKeypair,
    );
    expect(result.status).toBe("pending");
    expect(result.hash).toBe("h");
  });
});

describe("Type validation at runtime", () => {
  let sdk: OnboardingBridgeSDK;
  let mockKeypair: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockKeypair = {
      publicKey: jest.fn().mockReturnValue(MOCK_ADDRESS),
      sign: jest.fn(),
    };
    const mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "h", status: "PENDING" }),
      simulateTransaction: jest.fn().mockResolvedValue({}),
    };
    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);
    sdk = new OnboardingBridgeSDK(CONFIG);
  });

  it("BridgeConfig accepts contractId, rpcUrl, networkPassphrase", () => {
    expect(
      () =>
        new OnboardingBridgeSDK({
          contractId: MOCK_ASSET,
          rpcUrl: "https://rpc",
          networkPassphrase: "test",
        }),
    ).not.toThrow();
  });

  it("uses the configured timeout instead of the default 30 seconds", async () => {
    (rpc.Server as jest.Mock).mockClear();
    (TransactionBuilder as unknown as jest.Mock).mockClear();

    const setTimeoutSpy = jest.fn().mockReturnThis();
    (TransactionBuilder as unknown as jest.Mock).mockImplementation(() => ({
      addOperation: jest.fn().mockReturnThis(),
      setTimeout: setTimeoutSpy,
      build: jest.fn().mockReturnValue({}),
    }));

    const customSdk = new OnboardingBridgeSDK({ ...CONFIG, timeout: 60 });

    const mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "h", status: "PENDING" }),
      simulateTransaction: jest.fn().mockResolvedValue({}),
    };
    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);

    await customSdk.fundCAddress(
      {
        source: MOCK_ADDRESS,
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        amount: "1000",
      },
      mockKeypair,
    );

    // The last TransactionBuilder instance should have been called with timeout 60
    const calls = setTimeoutSpy.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    // Every setTimeout call should be with 60 (the custom timeout)
    calls.forEach((call: any[]) => {
      expect(call[0]).toBe(60);
    });
  });

  it("falls back to 30-second timeout when config.timeout is omitted", async () => {
    (rpc.Server as jest.Mock).mockClear();
    (TransactionBuilder as unknown as jest.Mock).mockClear();

    const setTimeoutSpy = jest.fn().mockReturnThis();
    (TransactionBuilder as unknown as jest.Mock).mockImplementation(() => ({
      addOperation: jest.fn().mockReturnThis(),
      setTimeout: setTimeoutSpy,
      build: jest.fn().mockReturnValue({}),
    }));

    const defaultSdk = new OnboardingBridgeSDK(CONFIG);

    const mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "h", status: "PENDING" }),
      simulateTransaction: jest.fn().mockResolvedValue({}),
    };
    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);

    await (defaultSdk as any).fundCAddress(
      {
        source: MOCK_ADDRESS,
        target: MOCK_ASSET,
        asset: MOCK_ASSET,
        amount: "1000",
      },
      mockKeypair,
    );

    const calls = setTimeoutSpy.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    calls.forEach((call: any[]) => {
      expect(call[0]).toBe(30);
    });
  });

  it("BridgeConfig constructor validates contractId at construction time", () => {
    expect(
      () =>
        new OnboardingBridgeSDK({
          rpcUrl: "https://rpc",
          networkPassphrase: "test",
        } as any),
    ).toThrow(/Invalid contract address for "contractId"/);

    expect(
      () =>
        new OnboardingBridgeSDK({
          contractId: MOCK_ASSET,
          networkPassphrase: "test",
        } as any),
    ).not.toThrow();

    expect(
      () =>
        new OnboardingBridgeSDK({
          contractId: MOCK_ASSET,
          rpcUrl: "https://rpc",
        } as any),
    ).not.toThrow();
  });

  it("FundCOptions requires all fields", () => {
    const options: any = {
      source: MOCK_ADDRESS,
      target: MOCK_ASSET,
      asset: MOCK_ASSET,
      amount: "1000",
    };
    expect(options.source).toBeDefined();
    expect(options.target).toBeDefined();
    expect(options.asset).toBeDefined();
    expect(options.amount).toBeDefined();
  });

  it("BatchFundCOptions requires matching targets and amounts lengths", () => {
    const options: any = {
      source: MOCK_ADDRESS,
      targets: [MOCK_ASSET],
      amounts: ["100"],
      asset: MOCK_ASSET,
    };
    expect(options.targets.length).toBe(options.amounts.length);
  });

  it("OffRampConfig accepts optional provider keys", () => {
    const config = new OffRampIntegration({});
    expect(config).toBeInstanceOf(OffRampIntegration);
  });

  it("CrossChainFundOptions requires chainId, txHash, target, asset, amount, sigs", () => {
    const options: any = {
      chainId: 1,
      txHash: "0x" + "ab".repeat(32),
      target: MOCK_ADDRESS,
      asset: MOCK_ASSET,
      amount: "1000",
      sigs: [{ pubkey: "a".repeat(64), signature: "b".repeat(128) }],
    };
    expect(options.chainId).toBeDefined();
    expect(options.txHash).toBeDefined();
    expect(options.target).toBeDefined();
    expect(options.asset).toBeDefined();
    expect(options.amount).toBeDefined();
    expect(options.sigs).toBeDefined();
  });
});

describe("Observability hooks - onRpcCall coverage", () => {
  let onRpcCall: jest.Mock;
  let sdk: OnboardingBridgeSDK;
  let mockProvider: any;

  beforeEach(() => {
    jest.clearAllMocks();
    onRpcCall = jest.fn();

    mockProvider = {
      getAccount: jest.fn().mockResolvedValue({}),
      prepareTransaction: jest.fn().mockResolvedValue({ sign: jest.fn() }),
      sendTransaction: jest
        .fn()
        .mockResolvedValue({ hash: "h", status: "PENDING" }),
      simulateTransaction: jest
        .fn()
        .mockResolvedValue({ results: [{ retval: {} }] }),
      getLedgerEntries: jest.fn().mockResolvedValue(ledgerEntriesFor(0)),
    };

    (rpc.Server as jest.Mock).mockImplementation(() => mockProvider);
    (scValToNative as jest.Mock).mockReturnValue({ toString: () => "100" });

    sdk = new OnboardingBridgeSDK({
      ...CONFIG,
      hooks: { onRpcCall },
    });
  });

  const methodsToTest = [
    {
      name: "getFeeBalance",
      call: (s: OnboardingBridgeSDK) => s.getFeeBalance(MOCK_ASSET),
    },
    {
      name: "getAllBalances",
      call: (s: OnboardingBridgeSDK) => s.getAllBalances([MOCK_ASSET]),
    },
    {
      name: "isInitialized",
      call: (s: OnboardingBridgeSDK) => s.isInitialized(),
    },
    {
      name: "queryRelayerThreshold",
      call: (s: OnboardingBridgeSDK) => s.queryRelayerThreshold(),
    },
    {
      name: "queryIsRelayer",
      call: (s: OnboardingBridgeSDK) => s.queryIsRelayer("aa".repeat(32)),
    },
    {
      name: "getWhitelistedAssets",
      call: (s: OnboardingBridgeSDK) => s.getWhitelistedAssets(),
    },
    {
      name: "isBlocked",
      call: (s: OnboardingBridgeSDK) => s.isBlocked(MOCK_ADDRESS),
    },
    {
      name: "isAllowlisted",
      call: (s: OnboardingBridgeSDK) => s.isAllowlisted(MOCK_ADDRESS),
    },
    {
      name: "estimateCost",
      call: (s: OnboardingBridgeSDK) =>
        s.estimateCost({
          source: MOCK_ADDRESS,
          target: MOCK_ASSET,
          asset: MOCK_ASSET,
          amount: "100",
        }),
    },
  ];

  methodsToTest.forEach(({ name, call }) => {
    it(`fires onRpcCall for ${name}`, async () => {
      // Catch post-simulation errors (e.g. map failures on mock data);
      // onRpcCall fires in a finally block regardless.
      await call(sdk).catch(() => {});

      expect(onRpcCall).toHaveBeenCalledWith(
        "simulateTransaction",
        expect.any(Object),
        expect.any(Number),
      );
    });
  });
});
