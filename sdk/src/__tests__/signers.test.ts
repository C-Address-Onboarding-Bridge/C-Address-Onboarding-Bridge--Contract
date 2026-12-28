/** #1286: the Signer interface, wallet adapters and the mock signer. */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Account, Keypair, Networks, Operation, TransactionBuilder, Transaction } from '@stellar/stellar-sdk';
import { keypairSigner, signTransactionWith, SignerError, classifyWalletError } from '../signers';
import { MockSigner } from '../signers/mock';
import { freighterSigner, type FreighterApi } from '../signers/freighter';
import { xbullSigner, type XBullSdk } from '../signers/xbull';
import { lobstrSigner, type LobstrApi } from '../signers/lobstr';

const NETWORK = Networks.TESTNET;
const user = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));

function makeTx(source = user, network = NETWORK): Transaction {
  return new TransactionBuilder(new Account(source.publicKey(), '41'), { fee: '100', networkPassphrase: network })
    .addOperation(Operation.bumpSequence({ bumpTo: '99' }))
    .setTimeout(30)
    .build();
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(SignerError);
    return (error as SignerError).code;
  }
  throw new Error('expected a SignerError');
}

describe('signTransactionWith', () => {
  it('signs with a keypair signer and returns a verifiable transaction', async () => {
    const tx = makeTx();
    const signed = await signTransactionWith(keypairSigner(user), tx, NETWORK);
    expect(signed.hash()).toEqual(tx.hash());
    expect(user.verify(signed.hash(), signed.signatures[0].signature())).toBe(true);
  });

  it('refuses a transaction the wallet signed for another network', async () => {
    // Same envelope, but its hash (which covers the passphrase) differs.
    const mock = new MockSigner({ keypair: user });
    mock.respondWith = (await signTransactionWith(keypairSigner(user), makeTx(user, Networks.FUTURENET), Networks.FUTURENET)).toXDR();
    expect(await code(signTransactionWith(mock, makeTx(), NETWORK))).toBe('WRONG_NETWORK');
  });

  it('refuses a changed transaction as TAMPERED, and an unsigned one as FAILED', async () => {
    const tx = makeTx();
    const changed = new TransactionBuilder(new Account(user.publicKey(), '41'), { fee: '9999', networkPassphrase: NETWORK })
      .addOperation(Operation.bumpSequence({ bumpTo: '99' }))
      .setTimeout(30)
      .build();
    changed.sign(user);
    expect(await code(signTransactionWith(new MockSigner({ respondWith: changed.toXDR() }), tx, NETWORK))).toBe('TAMPERED');
    expect(await code(signTransactionWith(new MockSigner({ respondWith: tx.toXDR() }), tx, NETWORK))).toBe('FAILED');
    expect(await code(signTransactionWith(new MockSigner({ respondWith: 'garbage' }), tx, NETWORK))).toBe('FAILED');
  });

  it('refuses a signature by a different key as WRONG_ACCOUNT', async () => {
    const tx = makeTx();
    const byOther = TransactionBuilder.fromXDR(tx.toXDR(), NETWORK) as Transaction;
    byOther.sign(other);
    const mock = new MockSigner({ keypair: user, respondWith: byOther.toXDR() });
    expect(await code(signTransactionWith(mock, tx, NETWORK))).toBe('WRONG_ACCOUNT');
  });

  it('wraps a plain error thrown by a custom signer', async () => {
    const broken = { name: 'custom', getPublicKey: async () => '', signTransaction: async () => { throw new Error('boom'); } };
    const error = await signTransactionWith(broken, makeTx(), NETWORK).catch((e) => e);
    expect(error).toBeInstanceOf(SignerError);
    expect(error.message).toBe('custom: boom');
  });

  it('keypairSigner refuses to sign as another account', async () => {
    expect(await code(signTransactionWith(keypairSigner(user), makeTx(), NETWORK, other.publicKey()))).toBe('WRONG_ACCOUNT');
  });
});

describe('MockSigner', () => {
  it('records requests and signs with its keypair', async () => {
    const mock = new MockSigner({ keypair: user });
    expect(await mock.getPublicKey()).toBe(user.publicKey());
    await signTransactionWith(mock, makeTx(), NETWORK, user.publicKey());
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0].options).toEqual({ networkPassphrase: NETWORK, address: user.publicKey() });
  });

  it('fails with the code it is given', async () => {
    const mock = new MockSigner({ failWith: 'USER_REJECTED' });
    expect(await code(signTransactionWith(mock, makeTx(mock.keypair), NETWORK))).toBe('USER_REJECTED');
    expect(await code(mock.getPublicKey())).toBe('USER_REJECTED');
  });
});

/** A fake of @stellar/freighter-api v2+, signing with `keypair`. */
function fakeFreighter(overrides: Partial<FreighterApi> = {}, keypair = user, network = NETWORK) {
  const calls: string[] = [];
  const api: FreighterApi = {
    isConnected: async () => (calls.push('isConnected'), { isConnected: true }),
    requestAccess: async () => (calls.push('requestAccess'), { address: keypair.publicKey() }),
    getNetworkDetails: async () => (calls.push('getNetworkDetails'), { networkPassphrase: network }),
    signTransaction: async (xdr, opts) => {
      calls.push(`signTransaction:${opts.address}`);
      const tx = TransactionBuilder.fromXDR(xdr, opts.networkPassphrase!);
      tx.sign(keypair);
      return { signedTxXdr: tx.toXDR(), signerAddress: keypair.publicKey() };
    },
    ...overrides,
  };
  return { api, calls };
}

describe('freighterSigner', () => {
  it('asks for access once, then signs as the active account', async () => {
    const { api, calls } = fakeFreighter();
    const signer = freighterSigner({ api });
    expect(signer.name).toBe('freighter');
    const tx = makeTx();
    const signed = await signTransactionWith(signer, tx, NETWORK, user.publicKey());
    expect(user.verify(signed.hash(), signed.signatures[0].signature())).toBe(true);
    await signer.signTransaction(tx.toXDR(), { networkPassphrase: NETWORK });
    expect(calls.filter((c) => c === 'requestAccess')).toHaveLength(1);
    expect(calls).toContain(`signTransaction:${user.publicKey()}`);
  });

  it('maps a user refusal to USER_REJECTED', async () => {
    const { api } = fakeFreighter({ signTransaction: async () => ({ signedTxXdr: '', error: { code: -4, message: 'User declined access' } }) });
    expect(await code(signTransactionWith(freighterSigner({ api }), makeTx(), NETWORK))).toBe('USER_REJECTED');
  });

  it('refuses a network mismatch before prompting', async () => {
    const { api, calls } = fakeFreighter({}, user, Networks.PUBLIC);
    expect(await code(signTransactionWith(freighterSigner({ api }), makeTx(), NETWORK))).toBe('WRONG_NETWORK');
    expect(calls.some((c) => c.startsWith('signTransaction'))).toBe(false);
  });

  it('refuses when a different account is active', async () => {
    const { api } = fakeFreighter({}, other);
    expect(await code(signTransactionWith(freighterSigner({ api }), makeTx(), NETWORK, user.publicKey()))).toBe('WRONG_ACCOUNT');
  });

  it('reports a missing or disabled extension as NOT_INSTALLED', async () => {
    const { api } = fakeFreighter({ isConnected: async () => ({ isConnected: false }) });
    expect(await code(freighterSigner({ api }).getPublicKey())).toBe('NOT_INSTALLED');
    // @stellar/freighter-api is an optional peer dependency and is not installed here.
    expect(await code(freighterSigner().getPublicKey())).toBe('NOT_INSTALLED');
  });
});

describe('xbullSigner and lobstrSigner (scaffolds)', () => {
  it('xBull connects, then signs through signXDR', async () => {
    const seen: any[] = [];
    const sdk: XBullSdk = {
      connect: async (p) => seen.push(['connect', p]),
      getPublicKey: async () => user.publicKey(),
      signXDR: async (xdr, opts) => {
        seen.push(['signXDR', opts]);
        const tx = TransactionBuilder.fromXDR(xdr, opts!.network!);
        tx.sign(user);
        return tx.toXDR();
      },
    };
    await signTransactionWith(xbullSigner({ sdk }), makeTx(), NETWORK);
    expect(seen).toEqual([
      ['connect', { canRequestPublicKey: true, canRequestSign: true }],
      ['signXDR', { network: NETWORK, publicKey: user.publicKey() }],
    ]);
    expect(await code(xbullSigner().getPublicKey())).toBe('NOT_INSTALLED');
    const rejecting: XBullSdk = { ...sdk, signXDR: async () => { throw new Error('User rejected the request'); } };
    expect(await code(signTransactionWith(xbullSigner({ sdk: rejecting }), makeTx(), NETWORK))).toBe('USER_REJECTED');
  });

  it('LOBSTR signs on the public network only', async () => {
    const api: LobstrApi = {
      isConnected: async () => true,
      getPublicKey: async () => user.publicKey(),
      signTransaction: async (xdr) => {
        const tx = TransactionBuilder.fromXDR(xdr, Networks.PUBLIC);
        tx.sign(user);
        return tx.toXDR();
      },
    };
    const signed = await signTransactionWith(lobstrSigner({ api }), makeTx(user, Networks.PUBLIC), Networks.PUBLIC);
    expect(signed.signatures).toHaveLength(1);
    expect(await code(signTransactionWith(lobstrSigner({ api }), makeTx(), NETWORK))).toBe('WRONG_NETWORK');
    expect(await code(lobstrSigner({ api: { ...api, isConnected: async () => false } }).getPublicKey())).toBe('NOT_INSTALLED');
  });

  it('classifies common wallet messages', () => {
    expect(classifyWalletError('User declined access')).toBe('USER_REJECTED');
    expect(classifyWalletError(new Error('Request denied'))).toBe('USER_REJECTED');
    expect(classifyWalletError({ message: 'Wallet is locked' })).toBe('NOT_CONNECTED');
    expect(classifyWalletError('network mismatch')).toBe('WRONG_NETWORK');
    expect(classifyWalletError('something else')).toBe('FAILED');
  });
});

describe('entry points', () => {
  const root = join(__dirname, '../..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  it('each wallet has its own entry point, backed by a source file', () => {
    for (const entry of ['./signers', './signers/freighter', './signers/xbull', './signers/lobstr', './signers/mock']) {
      const target: string = pkg.exports[entry].default;
      const source = target.replace('./dist/', 'src/').replace(/\.js$/, '.ts');
      expect(existsSync(join(root, source))).toBe(true);
      expect(pkg.exports[entry].types).toBe(target.replace(/\.js$/, '.d.ts'));
    }
    expect(pkg.exports['.'].default).toBe(`./${pkg.main}`);
    expect(pkg.peerDependenciesMeta['@stellar/freighter-api'].optional).toBe(true);
  });

  it('the main entry point and the signing core import no wallet adapter', () => {
    for (const file of ['src/index.ts', 'src/signers/index.ts', 'src/signers/signer.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).not.toMatch(/from '\.\/(signers\/)?(freighter|xbull|lobstr|mock)'/);
      expect(source).not.toMatch(/freighter-api|signer-extension-api/);
    }
  });
});
