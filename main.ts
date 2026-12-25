// Sandbox entrypoint for predicted-stocks-week-01 (program/v1, Node 22, stdlib only).
// Validates PREDICTED.json at the repository root (/bot) and copies it byte-identically
// to /output/PREDICTED.json. Live trading runs outside the sandbox via node/bot.mjs.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

const src = join(BOT_DIR, 'PREDICTED.json');
const dst = join(OUTPUT_DIR, 'PREDICTED.json');

try {
  const raw = readFileSync(src, 'utf8');
  const parsed = JSON.parse(raw) as {
    handle?: string;
    order?: { client_order_id?: string };
    receipt?: { signature?: string; agent_id?: string };
  };
  if (!parsed?.handle && !parsed?.receipt?.agent_id) {
    throw new Error('PREDICTED.json must include handle or receipt.agent_id');
  }
  if (!NONCE_RE.test(String(parsed?.order?.client_order_id ?? ''))) {
    throw new Error('PREDICTED.json order.client_order_id is not a valid mf1 bind nonce');
  }
  if (!parsed?.receipt?.signature || parsed.receipt.signature === '<PLACEHOLDER_SIGNATURE>') {
    throw new Error('PREDICTED.json is missing a signed venue receipt');
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(src, dst);
} catch (err) {
  console.error(`Failed to stage PREDICTED.json from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
