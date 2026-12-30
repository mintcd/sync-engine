'use client'
// @ts-ignore Optional peer dependency 'react' is provided by the host React / vinext application.
import * as React from 'react'
import { createSyncReactHooks, type ReactHooksLike } from './hooks.ts'

export * from './hooks.ts'

const bound = createSyncReactHooks(React as unknown as ReactHooksLike)

/** SSR-safe React / `vinext` hook acquiring a shared account-scoped browser `SyncEngine`. */
export const useSyncEngine = bound.useSyncEngine

/** SSR-safe React / `vinext` live query hook backed by `SyncEngine.watch()` and `useSyncExternalStore`. */
export const useLiveQuery = bound.useLiveQuery

/** Bind `<SyncProvider>`, `useSyncEngine`, `useLiveQuery`, `useDatabase`, and `useSyncStatus` once to `sync.config.ts`. */
export const createTypedSyncHooks = bound.createTypedSyncHooks
