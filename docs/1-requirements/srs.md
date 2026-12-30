# User Requirements

A user is a developer of a PWA who uses the sync-engine package.

**UR001.** User can initialize the sync-engine with a set of configuration options.

**UR002.** User can manipulate the data as if there is only one copy of the data.

**UR003.** The PWA should be able to work offline and sync data when the network is available.

**UR004.** User should be able to inspect the sync status.

# System Requirements

**SR001a.** The system provides an API to initialize the sync engine with a *schema representation*, and *local and remote available storages*

**SR001b.** For each combination of remote storage, the system generates compatible API endpoints, such that the PWA can query sufficient data from the remote storage to synchronize with the local storage.

**SR002.** The system provides an API to manipulate the data.

**SR003.** The system synchronizes the data between the local and remote databases in the background when the network is available.

For each database, the sync engine provides CLI commands to generate and validate the specific schema.

For each database, the sync engine must be able to compute an optimized functor.

For each remote database, the sync engine should be able to generate compatible API endpoints, such that the PWA can query sufficient data from the remote storage to synchronize with the local storage.