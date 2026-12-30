/** Primitive value type marker supported in schema declarations (`Bool`, `Int`, `String`, `Blob`). */
export type Primitive = {
  readonly type: 'Bool' | 'Int' | 'String' | 'Blob'
}

export const Type: {
  readonly [key in Primitive['type']]: { type: key }
} = Object.freeze({
  Bool: { type: 'Bool' },
  Int: { type: 'Int' },
  String: { type: 'String' },
  Blob: { type: 'Blob' },
})

export type Target = string | Primitive
export type Definition<Names extends string = string> = {
  readonly [entity: string]: {
    readonly [arrow: string]: Names | Primitive
  }
}

export const pathKey: unique symbol = Symbol.for('@mintcd/sync-engine/path') as never
export const owner: unique symbol = Symbol.for('@mintcd/sync-engine/owner') as never
export declare const schemaDef: unique symbol

/** Read the original targets and recorded constraints without reserving an entity name. */
export const schemaInfo: unique symbol = Symbol.for('@mintcd/sync-engine/schema') as never

export type Path<From extends string = string, To extends Target = Target> = {
  readonly from: From
  readonly arrows: readonly string[]
  readonly to: To
}

export type Expression<From extends string = string, To extends Target = Target> = {
  readonly [pathKey]: Path<From, To>
  readonly [owner]: symbol
}

// Keep the starting entity fixed while each arrow changes the current target.
type At<S extends Definition, From extends string, To extends Target> =
  Expression<From, To> & (To extends keyof S
    ? { readonly [Key in keyof S[To]]: At<S, From, S[To][Key]> }
    : {})

type Entities<S extends Definition> = {
  readonly [Name in keyof S & string]: At<S, Name, Name>
}

export type Constraint = {
  readonly kind: 'equal' | 'lessThanOrEqual'
  readonly left: Path
  readonly right: Path
  readonly [owner]: symbol
}

export type Schema<S extends Definition = {}> = Entities<S> & {
  /** Erased type-only carrier preserving the literal entity/arrow map `S` for typed builders. */
  readonly [schemaDef]?: S
  readonly [schemaInfo]: {
    readonly entities: Definition
    readonly constraints: readonly Constraint[]
  }
}

function compare(kind: Constraint['kind'], lhs: Expression, rhs: Expression): Constraint {
  const left = lhs?.[pathKey]
  const right = rhs?.[pathKey]
  if (!left || !right || lhs[owner] !== rhs[owner]) {
    throw new TypeError('Expected two paths from the same schema')
  }
  if (left.from !== right.from || left.to !== right.to) {
    throw new TypeError('Paths must have the same source and target')
  }
  if (kind === 'lessThanOrEqual' && left.to !== Type.Int) {
    throw new TypeError('lessThanOrEqual requires two Int paths')
  }
  return Object.freeze({ kind, left, right, [owner]: lhs[owner] })
}

export function equal<From extends string, To extends Target>(
  left: Expression<From, To>,
  right: Expression<NoInfer<From>, NoInfer<To>>
): Constraint {
  return compare('equal', left, right)
}

export function lessThanOrEqual<From extends string>(
  left: Expression<From, typeof Type.Int>,
  right: Expression<NoInfer<From>, typeof Type.Int>
): Constraint {
  return compare('lessThanOrEqual', left, right)
}

function snapshot(definition: Definition) {
  const entities = Object.entries(definition).map(([name, arrows]) => {
    if (!arrows || typeof arrows !== 'object' || Array.isArray(arrows)) {
      throw new TypeError(`Expected an arrow definition for "${name}"`)
    }
    for (const [key, target] of Object.entries(arrows)) {
      const valid = typeof target === 'string'
        ? Object.hasOwn(definition, target)
        : Object.values(Type).includes(target)
      if (!valid) throw new TypeError(`Invalid target for ${name}.${key}: ${String(target)}`)
    }
    return [name, Object.freeze({ ...arrows })] as const
  })
  return Object.freeze(Object.fromEntries(entities))
}

/** Declare all entities together so references can point forward or form cycles. */
export function defineSchema<const S extends Definition<keyof S & string>>(
  definition: S,
  constraints?: (entities: Entities<S>) => readonly Constraint[]
): Schema<S> {
  const entities = snapshot(definition)
  const scope = Symbol()

  // Resolve only the requested step. Following a cycle produces a longer path.
  function expression(from: string, to: Target, arrows: string[]): Expression {
    const path = Object.freeze({ from, to, arrows: Object.freeze(arrows) })
    return new Proxy(Object.freeze({ [pathKey]: path, [owner]: scope }), {
      get(root, key) {
        if (typeof key === 'symbol') return Reflect.get(root, key)
        if (typeof to === 'string' && Object.hasOwn(entities[to], key)) {
          return expression(from, entities[to][key], [...arrows, key])
        }
      },
    })
  }

  const paths = Object.freeze(Object.fromEntries(
    Object.keys(entities).map(name => [name, expression(name, name, [])])
  )) as Entities<S>
  const rules = constraints ? constraints(paths) : []
  if (!Array.isArray(rules) || rules.some(rule => rule?.[owner] !== scope || !rule.left || !rule.right)) {
    throw new TypeError('Expected an array of constraints from this schema')
  }

  const info = Object.freeze({ entities, constraints: Object.freeze([...rules]) })
  const schema = { ...paths, [schemaInfo]: info }
  Object.freeze(schema)
  return schema
}
