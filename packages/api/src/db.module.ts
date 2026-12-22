import { Global, Module, type DynamicModule } from "@nestjs/common";
import type { Pool } from "pg";
import { createDb } from "@tims/db";
import { DB, PG_POOL } from "./tokens";

@Global()
@Module({})
export class DbModule {
  static forPool(pool: Pool): DynamicModule {
    return {
      module: DbModule,
      providers: [{ provide: PG_POOL, useValue: pool }, { provide: DB, useFactory: () => createDb(pool) }],
      exports: [PG_POOL, DB],
    };
  }
}
