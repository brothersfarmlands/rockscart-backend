import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { CONFIG, Config } from './config';
import { Db } from './db';
import { LocalStorage, STORAGE, Storage } from './storage/storage';

export async function createApp(): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: process.env.NODE_ENV === 'test' ? false : ['log', 'warn', 'error'], rawBody: true });
  const config = app.get<Config>(CONFIG);
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.useBodyParser('json', { limit: '100kb' });
  // The Flutter app is not a browser and needs no CORS; only the listed portal websites may call the API from a browser.
  app.enableCors({ origin: config.corsOrigins.length ? config.corsOrigins : false, allowedHeaders: ['authorization', 'content-type', 'idempotency-key'] });
  const storage = app.get<Storage>(STORAGE);
  // With local storage, public pictures are served from /media; private delivery photos are never served from here.
  if (storage instanceof LocalStorage) app.useStaticAssets(storage.publicDir(), { prefix: '/media/', index: false, dotfiles: 'deny', maxAge: '7d' });
  app.enableShutdownHooks();
  return app;
}

export async function closeApp(app: INestApplication) {
  const db = app.get(Db);
  await app.close();
  await db.close();
}
