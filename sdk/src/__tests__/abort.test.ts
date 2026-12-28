/** #1287: AbortSignal on network and polling calls. */
import { Account, Keypair, Networks, StrKey, Transaction } from '@stellar/stellar-sdk';
import { OnboardingBridgeSDK } from '../bridge';
import { AbortError, abortableDelay, isAbortError, raceAbort } from '../abort';
import { withRetry, withRpcRetry } from '../retry';

const NETWORK = Networks.TESTNET;
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const user = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));
const commit = {
  source: user.publicKey(),
  target: StrKey.encodeContract(Buffer.alloc(32, 3)),
  asset: StrKey.encodeContract(Buffer.alloc(32, 4)),
  amountHash: 'ab'.repeat(32),
  deadline: 2_000_000_000,
};

function makeSdk(server: object, retry = true): OnboardingBridgeSDK {
  const sdk = new OnboardingBridgeSDK({ contractId: CONTRACT_ID, rpcUrl: 'https://soroban-testnet.stellar.org', networkPassphrase: NETWORK });
  (sdk as any).provider = retry ? withRpcRetry(server, { maxRetries: 5, baseDelayMs: 30_000, maxDelayMs: 30_000, jitter: false }) : server;
  return sdk;
}

/** A server whose transaction is never found, so *AndWait polls until stopped. */
function pendingServer() {
  return {
    getAccount: jest.fn(async () => new Account(user.publicKey(), '100')),
    prepareTransaction: jest.fn(async (tx: Transaction) => tx),
    sendTransaction: jest.fn(async () => ({ hash: 'ab'.repeat(32), status: 'PENDING' })),
    getTransaction: jest.fn(async () => ({ status: 'NOT_FOUND' })),
  };
}

async function rejection(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] }));
afterEach(() => {
  expect(jest.getTimerCount()).toBe(0); // no dangling timers after any test
  jest.useRealTimers();
});

describe('*AndWait({ signal })', () => {
  it('aborting during confirmation polling rejects with AbortError and clears the poll timer', async () => {
    const server = pendingServer();
    const controller = new AbortController();
    const pending = makeSdk(server).commitFundAndWait(commit, user, { signal: controller.signal });
    const settled = rejection(pending);

    await jest.advanceTimersByTimeAsync(3_500); // a few 1s polls
    const polls = server.getTransaction.mock.calls.length;
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(jest.getTimerCount()).toBe(1); // the next poll

    controller.abort();
    const error = await settled;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.name).toBe('AbortError');
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(server.getTransaction.mock.calls.length).toBe(polls); // polling stopped
  });

  it('an already-aborted signal rejects before any RPC call', async () => {
    const server = pendingServer();
    const error = await rejection(makeSdk(server).commitFundAndWait(commit, user, { signal: AbortSignal.abort('unmounted') }));
    expect(error).toBeInstanceOf(AbortError);
    expect(error.cause).toBe('unmounted');
    expect(error.message).toBe('The operation was aborted: unmounted');
    expect(server.getAccount).not.toHaveBeenCalled();
  });

  it('without a signal the same call still completes', async () => {
    const server = { ...pendingServer(), getTransaction: jest.fn(async () => ({ status: 'FAILED' })) };
    const result = await makeSdk(server).commitFundAndWait(commit, user);
    expect(result.status).toBe('failed');
  });
});

describe('withSignal', () => {
  it('aborts an RPC call in flight', async () => {
    const server = { ...pendingServer(), getAccount: jest.fn(() => new Promise<Account>(() => {})) };
    const controller = new AbortController();
    const settled = rejection(makeSdk(server).withSignal(controller.signal).commitFund(commit, user));
    await jest.advanceTimersByTimeAsync(0);
    expect(server.getAccount).toHaveBeenCalledTimes(1);
    controller.abort(new Error('component unmounted'));
    const error = await settled;
    expect(isAbortError(error)).toBe(true);
    expect(error.cause).toEqual(new Error('component unmounted'));
    expect(server.sendTransaction).not.toHaveBeenCalled();
  });

  it('cuts a retry backoff short and clears its timer', async () => {
    const transient = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const server = { ...pendingServer(), getAccount: jest.fn(async () => { throw transient(); }) };
    const controller = new AbortController();
    const settled = rejection(makeSdk(server).withSignal(controller.signal).commitFund(commit, user));
    await jest.advanceTimersByTimeAsync(0);
    expect(server.getAccount).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1); // the 30s backoff
    controller.abort();
    expect(await settled).toBeInstanceOf(AbortError);
    expect(jest.getTimerCount()).toBe(0);
    expect(server.getAccount).toHaveBeenCalledTimes(1);
  });

  it('a mutating method rejects instead of returning { status: "failed" } when aborted', async () => {
    const controller = new AbortController();
    const server = { ...pendingServer(), sendTransaction: jest.fn(async () => { controller.abort(); throw new Error('late'); }) };
    expect(await rejection(makeSdk(server, false).withSignal(controller.signal).commitFund(commit, user))).toBeInstanceOf(AbortError);
  });

  it('leaves the original instance and later calls unaffected', async () => {
    const server = pendingServer();
    const sdk = makeSdk(server);
    const view = sdk.withSignal(AbortSignal.abort());
    expect(await rejection(view.commitFund(commit, user))).toBeInstanceOf(AbortError);
    const result = await sdk.commitFund(commit, user);
    expect(result.status).toBe('pending');
    // A live signal that never fires changes nothing.
    expect((await sdk.withSignal(new AbortController().signal).commitFund(commit, user)).status).toBe('pending');
  });
});

describe('helpers', () => {
  it('abortableDelay resolves, or rejects and clears its timer', async () => {
    const done = abortableDelay(1_000);
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toBeUndefined();
    const controller = new AbortController();
    const cancelled = rejection(abortableDelay(1_000, controller.signal));
    controller.abort();
    expect(await cancelled).toBeInstanceOf(AbortError);
  });

  it('raceAbort passes results through and removes its listener', async () => {
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    await expect(raceAbort(Promise.resolve(5), controller.signal)).resolves.toBe(5);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('withRetry stops waiting on an attempt in flight when the signal fires', async () => {
    const controller = new AbortController();
    const settled = rejection(withRetry(() => new Promise(() => {}), { signal: controller.signal }));
    controller.abort('stop');
    expect(await settled).toBe('stop');
  });
});
