Folder structure:

```
src
  core
    schema.ts       # category-theoretic schema representation
    query.ts        # FQL query engine
    projections.ts  # projections to SQL and ordered key-value stores

  adapters
    indexeddb.ts
    d1.ts
```

Separate data manipulations and sync operations.
