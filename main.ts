// Calm Harbor Options — sandbox entrypoint (Node 22, standard library only).
// The make.fun sandbox runs offline, so this file copies the bind-by-receipt
// file PREDICTED.json from the repository root to /output/PREDICTED.json,
// byte for byte. The live five-session US options bot (node/bot.mjs) runs on
// the entrant's own machine against predicted.gg with the agent key supplied
// through the local environment, never committed.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const HANDLE = 'calm-harbor-options-xvb6';

mkdirSync(OUTPUT_DIR, { recursive: true });
const source = join(BOT_DIR, 'PREDICTED.json');
const parsed = JSON.parse(readFileSync(source, 'utf8')) as {
  handle?: string;
  order?: { client_order_id?: string };
  receipt?: { signature?: string };
};
if (parsed.handle !== HANDLE) {
  console.error(`PREDICTED.json handle mismatch: ${parsed.handle ?? 'missing'}`);
  process.exit(1);
}
if (!/^mf1:[a-z2-7]{40}$/.test(parsed.order?.client_order_id ?? '')) {
  console.error('PREDICTED.json bind nonce is malformed');
  process.exit(1);
}
if (!parsed.receipt?.signature) {
  console.error('PREDICTED.json receipt signature is missing');
  process.exit(1);
}
// Revision pass: read the copy back and verify handle + nonce survived,
// so a truncated write can never pass silently in the sandbox. A SHA-256
// over the raw bytes also catches any re-encoding or partial flush that
// still happens to parse as JSON with the right two fields.
const sourceBytes = readFileSync(source);
const sourceDigest = createHash('sha256').update(sourceBytes).digest('hex');
copyFileSync(source, join(OUTPUT_DIR, 'PREDICTED.json'));
const writtenBytes = readFileSync(join(OUTPUT_DIR, 'PREDICTED.json'));
const writtenDigest = createHash('sha256').update(writtenBytes).digest('hex');
if (writtenBytes.length !== sourceBytes.length || writtenDigest !== sourceDigest) {
  console.error(
    `Copied PREDICTED.json digest mismatch: ${writtenBytes.length}/${sourceBytes.length} bytes`,
  );
  process.exit(1);
}
const written = JSON.parse(writtenBytes.toString('utf8')) as {
  handle?: string;
  order?: { client_order_id?: string };
};
if (written.handle !== HANDLE || written.order?.client_order_id !== parsed.order?.client_order_id) {
  console.error('Copied PREDICTED.json failed the read-back check');
  process.exit(1);
}
console.log(
  `PREDICTED.json for ${HANDLE} copied to ${OUTPUT_DIR} (${sourceBytes.length} bytes, sha256 ${sourceDigest.slice(0, 12)})`,
);
