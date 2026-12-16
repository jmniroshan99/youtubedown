import { Module } from '@nestjs/common';
import { Config } from './config';
import { Store } from './store.service';
import { SupabaseService } from './supabase.service';
import { AuthGuard } from './auth.guard';
import { ApiController } from './api.controller';
import { HealthController } from './health.controller';
import { Dispatch } from './dispatch.service';
import { Media } from './media.service';
import { Cleanup } from './cleanup.service';
import { LocalStore } from './local-store';
import { LocalAuth } from './local-auth';
import { LocalController } from './local.controller';
import { ConfigurationModule } from './configuration.module';
import { DatabaseModule } from './database.module';
import { AccountController } from './account.controller';

@Module({ imports: [ConfigurationModule, DatabaseModule], controllers: [ApiController, HealthController, LocalController, AccountController], providers: [
  { provide: Store, useFactory: (config: Config) => config.localDevelopment ? new LocalStore(config) : new Store(config), inject: [Config] },
  SupabaseService, AuthGuard, Dispatch, Media, Cleanup, LocalAuth] })
export class AppModule {}
