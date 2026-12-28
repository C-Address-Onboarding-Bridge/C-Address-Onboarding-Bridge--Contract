/** #1289: fee-bump helpers and sponsored *AndWait calls. */
import {
  Account,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { buildFeeBump, FeeBumpError, minFeeBumpFee } from '../feeBump';
import { OnboardingBridgeSDK } from '../bridge';
import { withRpcRetry } from '../retry';

const NETWORK = Networks.TESTNET;
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const user = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));
const sponsor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6));

/**
 * A transaction shaped like a prepared Soroban call: inclusion + resource fee
 * in `fee`. `fee` is per operation, as TransactionBuilder takes it.
 */
function innerTx(fee = '154321', ops = 1): Transaction {
  const builder = new TransactionBuilder(new Account(user.publicKey(), '10'), { fee, networkPassphrase: NETWORK });
  for (let i = 0; i < ops; i++) builder.addOperation(Operation.bumpSequence({ bumpTo: String(20 + i) }));
  return builder.setTimeout(30).build();
}

describe('buildFeeBump', () => {
  it('wraps the signed inner envelope and signs only the outer one as the sponsor', () => {
    const inner = innerTx();
    inner.sign(user);
    const bump = buildFeeBump(inner, sponsor, 500_000);

    const envelope = xdr.TransactionEnvelope.fromXDR(bump.toXDR(), 'base64');
    expect(envelope.switch()).toBe(xdr.EnvelopeType.envelopeTypeTxFeeBump());
    const outer = envelope.feeBump();
    expect(StrKey.encodeEd25519PublicKey(outer.tx().feeSource().ed25519())).toBe(sponsor.publicKey());
    expect(outer.tx().fee().toString()).toBe('500000'); // 250000 base fee x (1 op + 1)
    // The inner envelope is carried unchanged, with the user's signature only.
    const innerEnvelope = outer.tx().innerTx().v1();
    expect(innerEnvelope.tx().toXDR('base64')).toBe(inner.toEnvelope().v1().tx().toXDR('base64'));
    expect(innerEnvelope.signatures()).toHaveLength(1);
    expect(user.verify(inner.hash(), innerEnvelope.signatures()[0].signature())).toBe(true);
    // The outer envelope carries the sponsor's signature over the fee-bump hash.
    expect(outer.signatures()).toHaveLength(1);
    expect(outer.signatures()[0].hint()).toEqual(sponsor.signatureHint());
    expect(sponsor.verify(bump.hash(), outer.signatures()[0].signature())).toBe(true);
    // Round-trips through the SDK parser as a fee bump.
    const parsed = TransactionBuilder.fromXDR(bump.toXDR(), NETWORK) as FeeBumpTransaction;
    expect(parsed).toBeInstanceOf(FeeBumpTransaction);
    expect(parsed.innerTransaction.hash()).toEqual(inner.hash());
  });

  it('defaults maxFee to the minimum: inner fee rate x (ops + 1)', () => {
    const inner = innerTx('154321', 1);
    inner.sign(user);
    expect(minFeeBumpFee(inner)).toBe(308_642n);
    expect(buildFeeBump(inner, { keypair: sponsor }).fee).toBe('308642');

    const twoOps = innerTx('151', 2); // total 302, rate 151
    twoOps.sign(user);
    expect(twoOps.fee).toBe('302');
    expect(minFeeBumpFee(twoOps)).toBe(453n);
    const cheap = innerTx('100', 1);
    cheap.sign(user);
    expect(minFeeBumpFee(cheap)).toBe(200n);
  });

  it('never exceeds maxFee: the base fee rounds down', () => {
    const inner = innerTx('1000', 2); // total 2000, rate 1000, minimum 3000
    inner.sign(user);
    expect(buildFeeBump(inner, { keypair: sponsor, maxFee: 10_001n }).fee).toBe('9999'); // 3333 x 3
    expect(buildFeeBump(inner, sponsor, '3000').fee).toBe('3000'); // explicit maxFee wins over the sponsor's
  });

  it('refuses an unsigned inner transaction, a fee bump, a low maxFee or a public-key-only sponsor', () => {
    expect(() => buildFeeBump(innerTx(), sponsor)).toThrow(/sign the inner transaction/);
    const inner = innerTx();
    inner.sign(user);
    expect(() => buildFeeBump(inner, sponsor, 308_641)).toThrow(new FeeBumpError('maxFee 308641 is below the minimum of 308642 stroops for this transaction'));
    expect(() => buildFeeBump(inner, sponsor, 'lots')).toThrow(/maxFee must be an integer/);
    expect(() => buildFeeBump(buildFeeBump(inner, sponsor) as any, sponsor)).toThrow(/already a fee bump/);
    expect(() => buildFeeBump(inner, Keypair.fromPublicKey(sponsor.publicKey()))).toThrow(/secret key/);
  });
});

describe('*AndWait with a sponsor', () => {
  const target = StrKey.encodeContract(Buffer.alloc(32, 3));
  const asset = StrKey.encodeContract(Buffer.alloc(32, 4));
  const commit = { source: user.publicKey(), target, asset, amountHash: 'ab'.repeat(32), deadline: 2_000_000_000 };

  function setup(sendFailures = 0) {
    const sent: string[] = [];
    let failures = sendFailures;
    const server = {
      getAccount: jest.fn(async () => new Account(user.publicKey(), '100')),
      prepareTransaction: jest.fn(async (tx: Transaction) => {
        // Like RPC: the prepared fee includes a resource fee.
        const prepared = TransactionBuilder.cloneFrom(tx, { fee: '154321', networkPassphrase: NETWORK }).build();
        return prepared;
      }),
      sendTransaction: jest.fn(async (tx: Transaction | FeeBumpTransaction) => {
        sent.push(tx.toXDR());
        if (failures-- > 0) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return { hash: tx.hash().toString('hex'), status: 'PENDING' };
      }),
      getTransaction: jest.fn(async () => ({ status: 'SUCCESS', returnValue: nativeToScVal(7n, { type: 'u64' }) })),
    };
    const sdk = new OnboardingBridgeSDK({ contractId: CONTRACT_ID, rpcUrl: 'https://soroban-testnet.stellar.org', networkPassphrase: NETWORK });
    // The real retry wrapper, with no backoff delay.
    (sdk as any).provider = withRpcRetry(server, { baseDelayMs: 0, maxDelayMs: 0, jitter: false });
    return { sdk, server, sent };
  }

  it('submits a fee bump paid by the sponsor, with the user signing the inner transaction', async () => {
    const { sdk, sent } = setup();
    const result = await sdk.commitFundAndWait(commit, user, { sponsor: { keypair: sponsor, maxFee: 1_000_000 } });
    expect(result).toEqual(expect.objectContaining({ status: 'success', commitmentId: 7n }));

    expect(sent).toHaveLength(1);
    const bump = TransactionBuilder.fromXDR(sent[0], NETWORK) as FeeBumpTransaction;
    expect(bump).toBeInstanceOf(FeeBumpTransaction);
    expect(bump.feeSource).toBe(sponsor.publicKey());
    expect(bump.fee).toBe('1000000');
    expect(bump.innerTransaction.source).toBe(user.publicKey());
    expect(user.verify(bump.innerTransaction.hash(), bump.innerTransaction.signatures[0].signature())).toBe(true);
    expect(sponsor.verify(bump.hash(), bump.signatures[0].signature())).toBe(true);
    expect(result.hash).toBe(bump.hash().toString('hex'));
  });

  it('works with the retry logic: a retried send resubmits the identical fee bump', async () => {
    const { sdk, sent, server } = setup(1);
    const result = await sdk.commitFundAndWait(commit, user, { sponsor });
    expect(result.status).toBe('success');
    expect(server.sendTransaction).toHaveBeenCalledTimes(2);
    expect(sent[1]).toBe(sent[0]);
    expect(TransactionBuilder.fromXDR(sent[0], NETWORK)).toBeInstanceOf(FeeBumpTransaction);
  });

  it('without a sponsor sends the plain transaction, and the sponsor does not leak into later calls', async () => {
    const { sdk, sent } = setup();
    await sdk.commitFundAndWait(commit, user, { sponsor });
    await sdk.commitFundAndWait(commit, user);
    expect(TransactionBuilder.fromXDR(sent[1], NETWORK)).toBeInstanceOf(Transaction);
  });

  it('a maxFee below the minimum fails the call before anything is sent', async () => {
    const { sdk, sent } = setup();
    const result = await sdk.fundCAddressTimelockedAndWait(
      { source: user.publicKey(), target, asset, amount: '100', releaseTime: 2_000_000_000 } as any,
      user,
      { sponsor: { keypair: sponsor, maxFee: 100 } },
    );
    expect(result.status).toBe('failed');
    expect((result as any).error).toMatch(/below the minimum/);
    expect(sent).toHaveLength(0);
  });
});
