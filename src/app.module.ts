import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { CatalogueController } from './catalogue/catalogue.controller';
import { CatalogueService } from './catalogue/catalogue.service';
import { AuthGuard, ErrorFilter } from './common/http';
import { CONFIG, Config, loadConfig } from './config';
import { CustomerController } from './customer/customer.controller';
import { Db } from './db';
import { OutboxWorker } from './notify/notify';
import { Firebase } from './firebase/firebase';
import { OrdersController } from './orders/orders.controller';
import { OrdersService } from './orders/orders.service';
import { AdminManageController } from './staff/admin-manage.controller';
import { AdminController } from './staff/admin.controller';
import { RazorpayController, RazorpayService } from './payments/razorpay';
import { OrderAlertsService } from './staff/alerts';
import { AreasController } from './staff/areas.controller';
import { PackerController } from './staff/packer.controller';
import { RiderController } from './staff/rider.controller';
import { STORAGE, createStorage } from './storage/storage';

@Module({
  controllers: [AuthController, CatalogueController, CustomerController, OrdersController, AdminController, AdminManageController, RiderController, PackerController, AreasController, RazorpayController],
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    { provide: Db, useFactory: (c: Config) => new Db(c.databaseUrl), inject: [CONFIG] },
    { provide: STORAGE, useFactory: (c: Config) => createStorage(c), inject: [CONFIG] },
    AuthService, CatalogueService, OrdersService, OutboxWorker, RazorpayService, OrderAlertsService, Firebase,
    // Every route needs a signed-in account unless it is explicitly marked @Public().
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
export class AppModule {}
