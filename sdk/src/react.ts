/**
 * @fileoverview Optional React hooks for the C-Address Onboarding Bridge SDK.
 *
 * This module is framework-agnostic at its core: it only imports types from
 * the SDK and `react`. It is published as a separate optional package
 * (`@c-address-bridge/react`) so the base SDK stays framework-free.
 *
 * Every hook exposes `{ data, loading, error, refetch }` so consumers can
 * render loading and error states without extra plumbing.
 *
 * @module react
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { OnboardingBridgeSDK } from './bridge';

/** Result shape shared by every hook in this module. */
export interface HookState<T> {
  /** Latest successfully resolved value, or `null` before the first success. */
  data: T | null;
  /** `true` while a request is in flight. */
  loading: boolean;
  /** Last error thrown by the SDK, or `null` when the last call succeeded. */
  error: Error | null;
  /** Re-run the underlying SDK call. */
  refetch: () => void;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Generic async-resource hook. Runs `loader` on mount and whenever `deps`
 * change, guarding against state updates after unmount and out-of-order
 * responses.
 */
function useAsyncResource<T>(
  loader: () => Promise<T>,
  deps: readonly unknown[],
  enabled: boolean,
): HookState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<Error | null>(null);
  const [nonce, setNonce] = useState(0);
  const requestId = useRef(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    loaderRef
      .current()
      .then((value) => {
        if (id !== requestId.current) return;
        setData(value);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (id !== requestId.current) return;
        setError(toError(err));
        setLoading(false);
      });
    return () => {
      // Invalidate in-flight responses when deps change or on unmount.
      requestId.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, enabled, nonce]);

  const refetch = useCallback(() => setNonce((n) => n + 1), []);

  return { data, loading, error, refetch };
}

/**
 * Fetch the bridge contract's raw token balance for `asset`.
 *
 * @example
 * ```tsx
 * const { data, loading, error } = useBridgeBalance(sdk, 'CD...usdc');
 * if (loading) return <Spinner />;
 * if (error) return <ErrorBanner error={error} />;
 * return <span>{data}</span>;
 * ```
 */
export function useBridgeBalance(
  sdk: OnboardingBridgeSDK,
  asset: string | null | undefined,
): HookState<string> {
  const enabled = Boolean(asset);
  return useAsyncResource<string>(
    () => sdk.getContractBalance(asset as string),
    [sdk, asset],
    enabled,
  );
}

/**
 * Fetch the current bridge fee in basis points (1 bps = 0.01%).
 */
export function useBridgeFee(sdk: OnboardingBridgeSDK): HookState<number> {
  return useAsyncResource<number>(() => sdk.getFee(), [sdk], true);
}

/**
 * Fetch the accumulated (uncollected) fee balance for `asset`.
 */
export function useFeeBalance(
  sdk: OnboardingBridgeSDK,
  asset: string | null | undefined,
): HookState<string> {
  const enabled = Boolean(asset);
  return useAsyncResource<string>(
    () => sdk.getFeeBalance(asset as string),
    [sdk, asset],
    enabled,
  );
}

/**
 * Fetch the next sequential nonce for `address`.
 */
export function useBridgeNonce(
  sdk: OnboardingBridgeSDK,
  address: string | null | undefined,
): HookState<number> {
  const enabled = Boolean(address);
  return useAsyncResource<number>(
    () => sdk.getNonce(address as string),
    [sdk, address],
    enabled,
  );
}

/**
 * Fetch the TVL buckets tracked for `asset`.
 */
export function useBridgeTvl(
  sdk: OnboardingBridgeSDK,
  asset: string | null | undefined,
): HookState<{ timelocked: string; commitments: string; crosschainReserve: string; accruedFees: string; total: string }> {
  const enabled = Boolean(asset);
  return useAsyncResource(
    () => sdk.queryTvl(asset as string),
    [sdk, asset],
    enabled,
  );
}

/**
 * Fetch the contract's token balances for several assets in one RPC call.
 */
export function useBridgeBalances(
  sdk: OnboardingBridgeSDK,
  assets: string[],
): HookState<Record<string, string>> {
  const key = assets.join(',');
  return useAsyncResource<Record<string, string>>(
    () => sdk.getAllBalances(assets),
    [sdk, key],
    assets.length > 0,
  );
}
