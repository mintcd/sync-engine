# ADR001 - Formal Model Specification

* **Status:** Accepted
* **Date:** 2024-12-20

## Context
Make the formal model more concrete for common use cases.


## Decisions
We choose the class of types $\bm{T} = \{\text{Bool}, \text{Int}, \text{String}, \text{Blob}\}$. The theory supports TypeScript's operations on these types. Optimization is left for later.

We support the following types of local storage: `IndexedDB`, `LocalStorage`, `Cache API` and `OFPS`. We support the following types of remote storage: `D1`, `R2` and `KV` from Cloudflare.