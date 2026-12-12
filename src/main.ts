import { Logger } from '@nestjs/common';
import { createApp } from './app';
import { CONFIG, Config } from './config';

async function main() {
  const app = await createApp();
  const config = app.get<Config>(CONFIG);
  await app.listen(config.port);
  new Logger('RocksCart').log(`API listening on port ${config.port} (${config.env})`);
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
