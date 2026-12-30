# Formal model

The [requirements](../1-requirements/srs.md) call for one logical dataset across local and remote stores. We use the categorical account of schemas and instances in [Algebraic Databases](https://arxiv.org/abs/1602.03501) to describe what the stores must agree on. The [synchronization model](./2-sync-model.md) extends this static foundation to offline-first concurrency, rebase, and partial views. [ADR003](../3-decisions/003-projection.md) describes how to store that data and the information needed to synchronize it.

## Schemas and instances

A schema $S$ is a category presented by objects, generating arrows and path equations. An object is either a user-defined entity or a primitive type in $\mathbf{T}$. [ADR001](../3-decisions/001-formal-model-specification.md) specifies $\mathbf{T}=\{\mathrm{Bool},\mathrm{Int},\mathrm{String},\mathrm{Blob}\}$.

A declared arrow between entities is an **internal reference**. A declared arrow from an entity to a primitive type is an **attribute** or **external reference**. In the [configuration example](../3-decisions/002-configuration.md), an employee has a manager, a department and a salary.

```mermaid
---
config:
  flowchart:
    padding: 2
---
flowchart TD
    Employee["Employee<br/>●"]:::object
    Department["Department<br/>●"]:::object
    Int["Int<br/>○"]:::object
    String["String<br/>○"]:::object

    Employee -->|manager| Employee
    Employee -->|worksIn| Department
    Department -->|secretary| Employee
    Employee -->|salary| Int
    Department -->|departmentName| String

    classDef object fill:none,stroke:none
```

An instance is a functor $I:S\to\mathbf{Set}$. For an entity $A$, $I(A)$ is the finite set of its current elements. A primitive type has a fixed set of values. Every declared arrow $f:A\to B$ gives a total function $I(f):I(A)\to I(B)$.

Paths compose these functions in traversal order. The empty path at $A$ denotes the identity on $I(A)$. For example, `Employee.manager.worksIn` follows `manager` and then `worksIn`. The bare expression `Department` returns the department at which evaluation started.

### Constraints

A path equation requires two paths with the same source and target to agree for every starting element. The example has two such equations.

| Equation | Meaning |
| --- | --- |
| `Employee.manager.worksIn = Employee.worksIn` | An employee and their manager work in the same department. |
| `Department.secretary.worksIn = Department` | A department's secretary works in that department. |

The algebraic theory of primitive types also supplies predicates on values. The rule `Employee.salary ≤ Employee.manager.salary` compares two integer values for each employee. It does not identify the two paths.

## From arrows to records

Let $G_A$ be the set of declared arrows with source entity $A$. The universal property of the product gives a unique function whose component at each $f\in G_A$ is $I(f)$.

$$
r_A:I(A)\longrightarrow\prod_{f\in G_A} I(\operatorname{cod}(f)),
\qquad r_A(x)=(I(f)(x))_{f\in G_A}.
$$

The tuple $r_A(x)$ is the record of outgoing values for $x$. Reading field $f$ recovers $I(f)(x)$. Storing the declared arrows suffices because every path can be evaluated by composing those functions. Two employees can have the same manager, department and salary, so the tuple alone cannot identify an employee.

### Identity and existence

For each entity $A$, let $U_A$ be a universe of UUIDs typed by $A$. Assign every element a distinct, stable UUID. Identify $I(A)$ with the finite subset of identifiers currently present. Replicas preserve these identifiers. The engine supplies them implicitly, leaving the declared arrows unchanged.

Write $R_A$ for the record type obtained by representing each internal reference by its target identifier and each attribute by its primitive value. For the fields `manager`, `worksIn` and `salary`, in that order,

$$
R_{\mathrm{Employee}} =
U_{\mathrm{Employee}}\times U_{\mathrm{Department}}\times \mathrm{Int}.
$$

Represent the population of $A$ by a finite partial map

$$
M_A:U_A\rightharpoonup R_A,\qquad \operatorname{dom}(M_A)=I(A).
$$

**Only record membership is partial.** Every live record supplies every declared field. In a valid instance, each reference $f:A\to B$ satisfies $M_A(k)[f]\in\operatorname{dom}(M_B)$ for every $k\in I(A)$. A cycle such as an employee and their department therefore needs only two identifiers and two complete records.

## Changes and transactions

A lookup at a particular identifier yields a record or $\bot$ for absence. A change at that identifier has a before value and an after value.

| Change | Before | After |
| --- | --- | --- |
| Insertion | $\bot$ | $r$ |
| Update | $r$ | $r'$ |
| Deletion | $r$ | $\bot$ |

A transaction takes a valid instance $I$ to a valid instance $I'$. Its intermediate steps may temporarily break a reference. A department and its first secretary can be created together. Deleting a referenced employee requires reassigning or removing all surviving references in the same transaction.

Validity concerns the whole resulting instance. If Sam earns 70 and Sam's manager Ada goes from 100 to 60, the resulting instance violates Sam's salary rule even though Sam's record did not change.

## Correctness of a projection

For a storage model $M$, let $E_M$ encode a complete instance with stable identifiers and $D_M$ recover the logical instance from a valid physical state. Decoding ignores auxiliary indexes and synchronization metadata. Different histories can therefore describe the same current instance.

A projection must preserve three properties.

1. **Round trip.** $D_M(E_M(I))=I$, including identifiers, references and primitive values.
2. **Path evaluation.** Every path starting at a live identifier yields the same target identifier or primitive value as in $I$. The empty path returns its starting identifier. Each subsequent step reads the field for one declared arrow, so correctness follows by induction on path length.
3. **State transitions.** Given the same complete instance and proposed changes, each store must accept the same valid transitions and decode to the same resulting instance. A constraint violation must leave the previous state intact.

These conditions describe complete instances. A partial replica may lack the record for a referenced identifier. Outside its known coverage, a missing record means **unknown**. A deletion is positive information about a change. The [synchronization model](./2-sync-model.md) formalizes this three-valued knowledge model, stream-defined coverage, guarded transactions, and rebase convergence across replicas.
