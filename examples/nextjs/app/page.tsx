'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { OnboardingBridgeSDK } from '@stellar/c-address-onboarding-bridge-sdk';
import { freighterSigner } from '@stellar/c-address-onboarding-bridge-sdk/signers/freighter';
import { Keypair, Networks, TransactionBuilder, rpc } from '@stellar/stellar-sdk';

const CONTRACT_ID = process.env.NEXT_PUBLIC_CONTRACT_ID ?? '';
const ASSET_ID = process.env.NEXT_PUBLIC_ASSET_ID ?? '';
const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? Networks.TESTNET;

const STROOPS_PER_UNIT = 10_000_000n;

/** Convert a decimal amount string (e.g. "1.5") to stroops as a string. */
function toStroops(amount: string): string {
  const [whole, frac = ''] = amount.trim().split('.');
  const padded = (frac + '0'.repeat(7)).slice(0, 7);
  return (BigInt(whole || '0') * STROOPS_PER_UNIT + BigInt(padded || '0')).toString();
}

export default function Home() {
  const [address, setAddress] = useState<string | null>(null);
  const [feeBps, setFeeBps] = useState<number | null>(null);
  const [target, setTarget] = useState('');
  const [amount, setAmount] = useState('1');
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const sdk = useMemo(
    () =>
      CONTRACT_ID
        ? new OnboardingBridgeSDK({
            contractId: CONTRACT_ID,
            rpcUrl: RPC_URL,
            networkPassphrase: NETWORK_PASSPHRASE,
          })
        : null,
    [],
  );

  const loadFee = useCallback(async () => {
    if (!sdk) return;
    try {
      setFeeBps(await sdk.getFee());
    } catch (error) {
      setStatus(`Could not read fee: ${(error as Error).message}`);
    }
  }, [sdk]);

  useEffect(() => {
    void loadFee();
  }, [loadFee]);

  const connect = useCallback(async () => {
    setBusy(true);
    setStatus(null);
    try {
      const signer = freighterSigner();
      setAddress(await signer.getPublicKey());
    } catch (error) {
      setStatus(`Wallet connection failed: ${(error as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, []);

  const fund = useCallback(async () => {
    if (!sdk || !address) return;
    setBusy(true);
    setStatus(null);
    try {
      const stroops = toStroops(amount);
      const signer = freighterSigner();
      const server = new rpc.Server(RPC_URL);
      const sourceAccount = await server.getAccount(address);

      // Build the same fund_c_address call the SDK submits, then let the
      // wallet sign it so the user approves the transaction in Freighter.
      const tx = new TransactionBuilder(sourceAccount, {
        fee: '100',
        networkPassphrase: NETWORK_PASSPHRASE,
      })
        .addOperation(
          sdk.contract.call(
            'fund_c_address',
            ...sdk.toScVals([
              { address },
              { address: target },
              { address: ASSET_ID },
              { value: BigInt(stroops), type: 'i128' },
            ]),
          ),
        )
        .setTimeout(30)
        .build();

      const prepared = await server.prepareTransaction(tx);
      const signedXdr = await signer.signTransaction(prepared.toXDR(), {
        networkPassphrase: NETWORK_PASSPHRASE,
        address,
      });
      const signed = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
      const response = await server.sendTransaction(signed);
      setStatus(`Submitted: ${response.hash}`);
    } catch (error) {
      setStatus(`Funding failed: ${(error as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [sdk, address, amount, target]);

  const feePreview = useMemo(() => {
    if (feeBps === null) return null;
    try {
      const stroops = BigInt(toStroops(amount));
      const fee = (stroops * BigInt(feeBps)) / 10_000n;
      return (Number(fee) / Number(STROOPS_PER_UNIT)).toFixed(7);
    } catch {
      return null;
    }
  }, [feeBps, amount]);

  if (!CONTRACT_ID || !ASSET_ID) {
    return (
      <main>
        <h1>C-Address Onboarding Bridge</h1>
        <p>
          Set <code>NEXT_PUBLIC_CONTRACT_ID</code> and <code>NEXT_PUBLIC_ASSET_ID</code> in{' '}
          <code>.env.local</code> (see <code>.env.example</code>) and reload.
        </p>
      </main>
    );
  }

  return (
    <main>
      <h1>C-Address Onboarding Bridge</h1>
      <p>
        Network: <code>{NETWORK_PASSPHRASE}</code>
      </p>

      <section style={{ marginBottom: '1.5rem' }}>
        {address ? (
          <p>
            Connected: <code>{address}</code>
          </p>
        ) : (
          <button onClick={connect} disabled={busy}>
            Connect Freighter
          </button>
        )}
      </section>

      <section style={{ display: 'grid', gap: '0.75rem', maxWidth: 480 }}>
        <label>
          Target C-address
          <input
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder="CC..."
            style={{ width: '100%' }}
          />
        </label>
        <label>
          Amount
          <input
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal"
            style={{ width: '100%' }}
          />
        </label>
        <p>
          Fee preview:{' '}
          {feeBps === null
            ? 'loading…'
            : `${feeBps / 100}% — ${feePreview ?? '—'} of the amount`}
        </p>
        <button onClick={fund} disabled={busy || !address || !target || !amount}>
          Fund C-address
        </button>
      </section>

      {status && <p style={{ marginTop: '1rem' }}>{status}</p>}
    </main>
  );
}
