#!/usr/bin/env node
/**
 * @fileoverview `cbridge` — command-line tool for common operator tasks (#1299).
 *
 * Wraps the SDK's query, fund and admin commands with JSON output so operators
 * stop writing ad hoc scripts and node snippets.
 *
 * Read-only commands (`query`, `fee`, `config`) never need a secret key.
 * Mutating commands (`fund`, `admin`) require an explicit confirmation flag
 * (`--yes`) and a signer secret from `--secret` or `CB_SECRET`.
 *
 * @example
 * ```sh
 * cbridge query --network testnet --contract CA... --target CC...
 * cbridge fund --network testnet --contract CA... --target CC... \
 *   --asset CD... --amount 1000000 --secret S... --yes
 * cbridge admin set-fee-bps --network testnet --contract CA... \
 *   --bps 25 --secret S... --yes
 * ```
 */
import { Keypair } from '@stellar/stellar-sdk';
import { OnboardingBridgeSDK } from './bridge';
import { NETWORKS, type NetworkName } from './networks';

/** Parsed command-line arguments: positional words plus `--flag value` pairs. */
export interface ParsedArgs {
  command: string;
  subcommand?: string;
  flags: Record<string, string | boolean>;
}

/** Parse `process.argv.slice(2)` into a {@link ParsedArgs}. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0] ?? '', subcommand: positional[1], flags };
}

function str(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' ? value : undefined;
}

function required(flags: Record<string, string | boolean>, key: string): string {
  const value = str(flags, key);
  if (!value) throw new Error(`missing required flag --${key}`);
  return value;
}

/** Build an SDK instance from `--network` / `--contract` / `--rpc-url`. */
export function sdkFromFlags(flags: Record<string, string | boolean>): OnboardingBridgeSDK {
  const network = (str(flags, 'network') ?? 'testnet') as NetworkName;
  const preset = NETWORKS[network];
  if (!preset) throw new Error(`unknown network: ${network}`);
  return new OnboardingBridgeSDK({
    contractId: required(flags, 'contract'),
    rpcUrl: str(flags, 'rpc-url') ?? preset.rpcUrl,
    networkPassphrase: preset.networkPassphrase,
  });
}

/** Resolve the signing keypair for a mutating command. */
export function signerFromFlags(flags: Record<string, string | boolean>): Keypair {
  const secret = str(flags, 'secret') ?? process.env.CB_SECRET;
  if (!secret) throw new Error('missing signer: pass --secret or set CB_SECRET');
  return Keypair.fromSecret(secret);
}

/** Throw unless the operator explicitly confirmed a mutating command. */
export function requireConfirmation(flags: Record<string, string | boolean>, what: string): void {
  if (flags.yes !== true) {
    throw new Error(`refusing to ${what} without --yes`);
  }
}

/** Read-only commands: no key required. */
async function runQuery(args: ParsedArgs): Promise<unknown> {
  const sdk = sdkFromFlags(args.flags);
  const target = required(args.flags, 'target');
  const asset = str(args.flags, 'asset');
  const anySdk = sdk as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  if (typeof anySdk.getCAddressInfo === 'function') {
    return anySdk.getCAddressInfo(target, asset);
  }
  if (typeof anySdk.getBalance === 'function') {
    return anySdk.getBalance(target, asset);
  }
  throw new Error('query: no read-only query method available on this SDK build');
}

/** Fund a C-address. Requires `--yes`. */
async function runFund(args: ParsedArgs): Promise<unknown> {
  requireConfirmation(args.flags, 'fund a C-address');
  const sdk = sdkFromFlags(args.flags);
  const keypair = signerFromFlags(args.flags);
  return sdk.fundCAddress(
    {
      source: str(args.flags, 'source') ?? keypair.publicKey(),
      target: required(args.flags, 'target'),
      asset: required(args.flags, 'asset'),
      amount: required(args.flags, 'amount'),
    },
    keypair,
  );
}

/** Admin commands. Every one requires `--yes`. */
async function runAdmin(args: ParsedArgs): Promise<unknown> {
  const sub = args.subcommand;
  if (!sub) throw new Error('admin: missing subcommand');
  requireConfirmation(args.flags, `run admin ${sub}`);
  const sdk = sdkFromFlags(args.flags);
  const keypair = signerFromFlags(args.flags);
  const anySdk = sdk as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const method = `admin_${sub.replace(/-/g, '_')}`;
  const fn = anySdk[method] ?? anySdk[sub.replace(/-/g, '_')];
  if (typeof fn !== 'function') {
    throw new Error(`admin: unknown subcommand ${sub}`);
  }
  return fn.call(sdk, args.flags, keypair);
}

/** Entry point. Prints JSON to stdout; errors go to stderr with exit code 1. */
export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  try {
    let result: unknown;
    switch (args.command) {
      case 'query':
        result = await runQuery(args);
        break;
      case 'fund':
        result = await runFund(args);
        break;
      case 'admin':
        result = await runAdmin(args);
        break;
      case 'config':
        result = { network: str(args.flags, 'network') ?? 'testnet', networks: Object.keys(NETWORKS) };
        break;
      default:
        throw new Error(
          'usage: cbridge <query|fund|admin|config> [options] (see docs/cli.md)',
        );
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error: any) {
    process.stderr.write(`${JSON.stringify({ error: error?.message ?? String(error) })}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
