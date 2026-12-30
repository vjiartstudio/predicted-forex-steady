// Sandbox entrypoint for predicted-forex-week-01 (Node 22, standard library only).
// Validates PREDICTED.json, then copies it from the repository root (/bot) to
// /output/PREDICTED.json. The grading sandbox runs offline with env_secrets: false;
// live trading runs on the entrant's own machine via node/bot.mjs.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BYTES = 16384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`PREDICTED.json invalid: ${message}`);
  process.exit(1);
}

const source = join(BOT_DIR, 'PREDICTED.json');

let size: number;
try {
  size = statSync(source).size;
} catch (err) {
  fail(`cannot stat ${source}: ${(err as Error).message}`);
}
if (size >= MAX_BYTES) fail(`${size} bytes, must be under ${MAX_BYTES}`);

let doc: unknown;
try {
  doc = JSON.parse(readFileSync(source, 'utf8'));
} catch (err) {
  fail(`not valid JSON: ${(err as Error).message}`);
}

const root = doc as Record<string, unknown>;
if (typeof root.handle !== 'string' || root.handle.trim() === '') {
  fail('missing non-empty "handle"');
}
const order = root.order as Record<string, unknown> | undefined;
if (!order || typeof order !== 'object') fail('missing "order" object');
const clientOrderId = order.client_order_id;
if (typeof clientOrderId !== 'string' || !NONCE_RE.test(clientOrderId)) {
  fail('order.client_order_id must match ^mf1:[a-z2-7]{40}$');
}
const receipt = root.receipt as Record<string, unknown> | undefined;
if (!receipt || typeof receipt !== 'object' || Object.keys(receipt).length === 0) {
  fail('missing non-empty "receipt" object');
}
if (typeof receipt.order_id !== 'string' || receipt.order_id.trim() === '') {
  fail('receipt.order_id missing');
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(source, join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
console.log(`PREDICTED.json validated (${size} bytes, @${root.handle}) and copied to ${OUTPUT_DIR}`);
