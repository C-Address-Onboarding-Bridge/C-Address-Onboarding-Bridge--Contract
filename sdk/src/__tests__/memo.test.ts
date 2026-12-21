/** #1292: typed memos that respect Stellar's memo limits. */
import { Memo, StrKey } from '@stellar/stellar-sdk';
import {
  cexDepositMemo,
  decodeCexDepositMemo,
  fitMemo,
  fromStellarMemo,
  MEMO_ID_MAX,
  MemoError,
  toStellarMemo,
} from '../memo';
import { OffRampIntegration } from '../offramp';

const C_ADDRESS = StrKey.encodeContract(Buffer.alloc(32, 7));
const HASH = 'ab'.repeat(32);

function memoError(fn: () => unknown): MemoError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MemoError);
    return error as MemoError;
  }
  throw new Error('expected a MemoError');
}

describe('text memos', () => {
  it('accepts up to 28 bytes', () => {
    expect(fitMemo('INV-2041')).toEqual({ type: 'text', value: 'INV-2041' });
    expect(fitMemo('x'.repeat(28), 'text').value).toHaveLength(28);
    expect(fitMemo('')).toEqual({ type: 'text', value: '' });
  });

  it('throws on 29 bytes, counting UTF-8 bytes rather than characters', () => {
    const e = memoError(() => fitMemo('x'.repeat(29)));
    expect(e.code).toBe('MEMO_TEXT_TOO_LONG');
    expect(e.memoType).toBe('text');
    expect(e.message).toMatch(/29 bytes; the limit is 28/);
    // 14 two-byte characters fit, 15 do not.
    expect(fitMemo('é'.repeat(14)).value).toBe('é'.repeat(14));
    expect(memoError(() => fitMemo('é'.repeat(15))).code).toBe('MEMO_TEXT_TOO_LONG');
  });

  it('never turns a number into a text memo, or digits into an id', () => {
    expect(memoError(() => fitMemo(5, 'text')).code).toBe('MEMO_TYPE_MISMATCH');
    expect(fitMemo('123')).toEqual({ type: 'text', value: '123' });
  });
});

describe('id memos', () => {
  it('accepts u64 from a number, bigint or decimal string', () => {
    expect(fitMemo(3_920_144)).toEqual({ type: 'id', value: '3920144' });
    expect(fitMemo(MEMO_ID_MAX)).toEqual({ type: 'id', value: '18446744073709551615' });
    expect(fitMemo('0', 'id')).toEqual({ type: 'id', value: '0' });
  });

  it('throws outside 0..2^64-1 or on a non-integer', () => {
    for (const bad of [MEMO_ID_MAX + 1n, -1n, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '18446744073709551616', '12a', ' 1', '-3']) {
      expect(memoError(() => fitMemo(bad as any, 'id')).code).toBe('MEMO_ID_INVALID');
    }
  });
});

describe('hash and return memos', () => {
  it('accept exactly 32 bytes, as hex or bytes', () => {
    expect(fitMemo(HASH.toUpperCase(), 'hash')).toEqual({ type: 'hash', value: HASH });
    expect(fitMemo(Buffer.alloc(32, 0xab))).toEqual({ type: 'hash', value: HASH });
    expect(fitMemo(HASH, 'return')).toEqual({ type: 'return', value: HASH });
  });

  it('throw on any other length', () => {
    for (const bad of ['ab'.repeat(31), 'ab'.repeat(33), 'zz'.repeat(32), Buffer.alloc(31), Buffer.alloc(33)]) {
      expect(memoError(() => fitMemo(bad, 'hash')).code).toBe('MEMO_HASH_INVALID');
      expect(memoError(() => fitMemo(bad, 'return')).memoType).toBe('return');
    }
  });
});

describe('stellar-sdk conversion', () => {
  it('round-trips every memo type through Memo', () => {
    for (const memo of [fitMemo('hello'), fitMemo(42n), fitMemo(HASH, 'hash'), fitMemo(HASH, 'return')]) {
      const sdkMemo = toStellarMemo(memo);
      expect(sdkMemo.type).toBe(memo.type);
      expect(fromStellarMemo(sdkMemo)).toEqual(memo);
    }
    expect(fromStellarMemo(Memo.none())).toBeNull();
  });

  it('re-checks a hand-built memo, which stellar-sdk would accept above u64', () => {
    expect(memoError(() => toStellarMemo({ type: 'id', value: '18446744073709551616' })).code).toBe('MEMO_ID_INVALID');
  });
});

describe('CEX deposit memos', () => {
  it('carry the C-address as a 32-byte hash memo and decode back to it', () => {
    const memo = cexDepositMemo(C_ADDRESS);
    expect(memo).toEqual({ type: 'hash', value: '07'.repeat(32) });
    expect(decodeCexDepositMemo(memo)).toBe(C_ADDRESS);
    expect(decodeCexDepositMemo(toStellarMemo(memo))).toBe(C_ADDRESS);
  });

  it('refuse a target that is not a C-address', () => {
    const g = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
    expect(memoError(() => cexDepositMemo(g)).code).toBe('MEMO_HASH_INVALID');
    expect(memoError(() => cexDepositMemo('bridge:C')).code).toBe('MEMO_HASH_INVALID');
  });

  it('decode anything else to null', () => {
    expect(decodeCexDepositMemo(fitMemo('bridge:C'))).toBeNull();
    expect(decodeCexDepositMemo(fitMemo(HASH, 'return'))).toBeNull();
    expect(decodeCexDepositMemo(Memo.id('5'))).toBeNull();
    expect(decodeCexDepositMemo({ type: 'hash', value: 'nothex' })).toBeNull();
  });

  it('the legacy bridge:<C-address> text memo is 63 bytes, which is why it was replaced', () => {
    const offramp = new OffRampIntegration({});
    const legacy = offramp.generateCEXDepositMemo(C_ADDRESS);
    expect(Buffer.byteLength(legacy)).toBe(63);
    expect(memoError(() => fitMemo(legacy)).code).toBe('MEMO_TEXT_TOO_LONG');

    const memo = offramp.generateCEXDepositHashMemo(C_ADDRESS);
    expect(memo.type).toBe('hash');
    expect(offramp.decodeCEXDepositHashMemo(memo)).toBe(C_ADDRESS);
  });
});
