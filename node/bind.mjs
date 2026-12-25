// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22+, stdlib only).
// Places one 24/7 resting far-below-touch BTC-USD limit buy ($1) with the deterministic
// mf1:<40-char base32> nonce and writes ../PREDICTED.json with { handle, order, receipt }.
// Never fills, so out_of_class_fills stays 0. Safe to re-run (idempotent client_order_id).

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apiCall, loadCredentials } from './venue.mjs';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

async function main() {
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  if (!accountId) {
    throw new Error('Set MAKEFUN_ACCOUNT_ID to your make.fun account ID');
  }
  const creds = loadCredentials();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || creds.handle;
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || creds.agent_id || creds.id;
  const key = process.env.CT_API_KEY?.trim() || creds.api_key;
  if (!handle || !agentId || !key) {
    throw new Error('Missing handle, agent_id, or api_key in credentials/env');
  }

  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  const nonce = computeBindNonce(slug, accountId, agentId);

  const accepted = await apiCall('POST', '/v1/orders', {
    key,
    json: {
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    },
  });

  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('Venue returned an incomplete bind receipt');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error(`Bind nonce mismatch: got ${accepted.order.client_order_id}`);
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Bound @${handle} (${nonce}, order=${accepted.receipt.order_id}) -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
