# Sponsored funding with fee-bump transactions

Funding calls can be sponsored by a relayer when the source account has no XLM.
The source still supplies the token authorization required by
`fund_c_address`; the fee-bump fee source only pays the network fee.

1. Build the inner transaction from the source account, including the normal
   `fund_c_address` contract invocation.
2. Sign the inner transaction with the source key. This preserves the source's
   Soroban authorization entry; the sponsor cannot replace it.
3. Wrap the signed inner transaction in a fee-bump transaction whose fee source
   is the sponsor, then sign the wrapper with the sponsor key.
4. Submit the fee-bump envelope to the testnet Horizon/RPC endpoint and wait
   for the inner transaction result.

The fee-bump wrapper does not change the contract call, token amount, nonce, or
deadline. Estimate resources from a simulated inner transaction and add the
fee-bump base fee to the sponsor's budget. Re-simulate after changing the
operation list; fee-bump envelopes cannot make an underfunded source account's
authorization valid.

In the Stellar SDK this is the `TransactionBuilder.buildFeeBumpTransaction`
path (or the equivalent `FeeBumpTransaction` constructor). Keep the inner
transaction's network passphrase and sequence number unchanged.
