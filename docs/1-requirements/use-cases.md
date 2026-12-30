# Use Cases

## UC001 - Sync Engine Initialization

In this use case, the user declares the schema, options, local and remote databases. The sync engine returns an engine object that can be used to query the local database and synchronize with the remote database.
```mermaid
sequenceDiagram
    User->>Engine: Declares schema, options, local and remote databases
    Engine-->>User: Returns an 𝚎𝚗𝚐𝚒𝚗𝚎 object
```

## UC002 - Query `Select`

This use case is executed once the sync engine is initialized.

The user queries the local database, which is in this case contains only `IndexedDB`, for a subset of the data. The sync engine returns the local query result optimistically and asynchronously commands the service worker to synchronize with the remote database. The service worker returns the sync status to the sync engine, which updates the local query result if it is obsolete.

```mermaid
sequenceDiagram
    User->>Engine: Queries 𝚜𝚎𝚕𝚎𝚌𝚝
    Engine->>IndexedDB: Queries 𝚜𝚎𝚕𝚎𝚌𝚝
    IndexedDB-->>User: Returns local query result
    Engine->>ServiceWorker: Commands 𝚜𝚢𝚗𝚌
    ServiceWorker->>Engine: Returns sync status

    alt obsolete
        Engine->>IndexedDB: Updates local query result
        Engine-->>User: Updates local query result
    end
```