// Optional: run the push / WhatsApp sender as its own process (set OUTBOX_WORKER=false on the API then).
import { loadConfig } from '../config';
import { Db } from '../db';
import { Firebase } from '../firebase/firebase';
import { OutboxWorker } from '../notify/notify';

async function main() {
  const config = loadConfig();
  const db = new Db(config.databaseUrl);
  const worker = new OutboxWorker(db, config, new Firebase(config));
  let stop = false;
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { stop = true; });
  console.log('RocksCart notification worker running');
  while (!stop) {
    const n = await worker.processBatch().catch((e) => { console.error(e instanceof Error ? e.message : e); return 0; });
    if (n === 0) await new Promise((r) => setTimeout(r, config.worker.intervalMs));
  }
  await db.close();
}
void main();
