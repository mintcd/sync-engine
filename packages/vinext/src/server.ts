import { openD1RecordDatabase } from "@mintcd/sync-engine/adapters/d1";
import type { D1Binding, D1CollectionMappings } from "@mintcd/sync-engine/adapters/d1";
import { createRecordSyncAuthority } from "@mintcd/sync-engine/server";
import { createSyncHandler } from "@mintcd/sync-engine/transport/http-server";
import type { SyncHandlerOptions } from "@mintcd/sync-engine/transport/http-server";
import { createCrudPolicy } from "@mintcd/sync-engine/records";
import type { CrudModel, CrudModelDefinition, CrudIntent, CrudOperation, CrudRejection, CrudSchema, RecordDecisionPolicy } from "@mintcd/sync-engine/records";

export interface VinextServerOptions<D extends CrudModelDefinition, Context> {
  readonly model: CrudModel<D>;
  readonly database: () => D1Binding;
  readonly collections: D1CollectionMappings<CrudSchema<D>>;
  readonly tablePrefix?: string;
  readonly resolveContext: SyncHandlerOptions<CrudIntent<D>, CrudOperation<D>, CrudRejection, Context>["resolveContext"];
  readonly policy?: RecordDecisionPolicy<CrudSchema<D>, CrudIntent<D>, CrudOperation<D>, CrudRejection, Context>;
}

export function createVinextSyncHandler<D extends CrudModelDefinition, Context>(options: VinextServerOptions<D, Context>) {
  return createSyncHandler({ model: options.model, resolveContext: options.resolveContext,
    async getAuthority(_context, streamId) {
      const database = await openD1RecordDatabase({ database: options.database(), streamId, model: options.model, collections: options.collections,
        ...(options.tablePrefix === undefined ? {} : { tablePrefix: options.tablePrefix }),
      });
      return createRecordSyncAuthority({ database, model: options.model, policy: options.policy ?? createCrudPolicy(options.model) });
    },
  });
}
