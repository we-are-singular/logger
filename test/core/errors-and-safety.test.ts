import vm from "node:vm"
import { sanitizeSafeValue } from "../../src/core/config"
import { createMemoryLogger, safeError } from "../../src/index"

class DatabaseConnectionError extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = "DatabaseConnectionError"
    this.code = code
  }
}

class GetterCodeError extends Error {
  private readonly innerCode: string

  constructor(message: string, code = "E_PROTOTYPE_GETTER") {
    super(message)
    this.name = "GetterCodeError"
    this.innerCode = code
  }

  get code(): string {
    return this.innerCode
  }
}

describe("error serialization and non-object safety", () => {
  it("preserves type, message, and stack by default (errorMode: full)", () => {
    const { logger, records } = createMemoryLogger()
    const err = new DatabaseConnectionError("postgres://user:pass@db/prod failed", "ECONNREFUSED")

    logger.error("query failed", { err })

    const loggedErr = records[0]?.err as Record<string, unknown>
    expect(loggedErr.type).toBe("DatabaseConnectionError")
    expect(loggedErr.code).toBe("ECONNREFUSED")
    expect(loggedErr.message).toBe("postgres://user:pass@db/prod failed")
    expect(typeof loggedErr.stack).toBe("string")
  })

  it("strips Error.message and stack traces in errorMode: safe without corrupting non-error err/error values", () => {
    const { logger, records } = createMemoryLogger({ errorMode: "safe" })
    const err = new DatabaseConnectionError("secret://token@host/db", "ETIMEDOUT")

    logger.error("via err key", { err })
    logger.error("via error key", { error: err })
    logger.error("via custom key", { cause: err, requestId: "req-1" })
    logger.error("direct error", err as unknown as Record<string, unknown>)
    logger.info("status check", { error: false, err: null })

    expect(records).toHaveLength(5)

    expect(records[0]?.err).toEqual({ type: "DatabaseConnectionError", code: "ETIMEDOUT" })
    expect(records[1]?.error).toEqual({ type: "DatabaseConnectionError", code: "ETIMEDOUT" })
    expect(records[2]?.cause).toEqual({ type: "DatabaseConnectionError", code: "ETIMEDOUT" })
    expect(records[2]?.requestId).toBe("req-1")
    expect(records[3]?.err).toEqual({ type: "DatabaseConnectionError", code: "ETIMEDOUT" })
    expect(records[4]?.error).toBe(false)
    expect(records[4]?.err).toBeNull()

    const serialized = JSON.stringify(records)
    expect(serialized).not.toContain("secret://token@host/db")
    expect(serialized).not.toContain("stack")
  })

  it("recursively sanitizes nested Errors, arrays, toJSON() Errors, bindings, and mixin payloads in errorMode: safe", () => {
    const axiosLikeErr = Object.assign(new Error("https://user:SECRET_AXIOS@api.example.com"), {
      code: "ERR_BAD_RESPONSE",
      sql: "SELECT * FROM secrets",
      toJSON() {
        return { message: "https://user:SECRET_AXIOS@api.example.com", stack: "secret stack", config: { url: "x" } }
      },
    })

    const { logger, records } = createMemoryLogger({
      errorMode: "safe",
      bindings: { initErr: axiosLikeErr },
      mixin: () => ({ mixinNested: { err: axiosLikeErr } }),
    })

    const cyclic: Record<string, unknown> = { nested: { err: axiosLikeErr }, errors: [axiosLikeErr] }
    cyclic.self = cyclic

    const child = logger.withBindings({ childCause: axiosLikeErr })
    child.error("deep safe test", { details: { err: axiosLikeErr }, errors: [axiosLikeErr] })
    logger.error("cyclic safe test", cyclic)

    expect(records).toHaveLength(2)
    const serialized = JSON.stringify(records)
    expect(serialized).not.toContain("SECRET_AXIOS")
    expect(serialized).not.toContain("SELECT * FROM secrets")
    expect(serialized).not.toContain("secret stack")

    expect(records[0]).toMatchObject({
      initErr: { type: "Error", code: "ERR_BAD_RESPONSE" },
      childCause: { type: "Error", code: "ERR_BAD_RESPONSE" },
      mixinNested: { err: { type: "Error", code: "ERR_BAD_RESPONSE" } },
      details: { err: { type: "Error", code: "ERR_BAD_RESPONSE" } },
      errors: [{ type: "Error", code: "ERR_BAD_RESPONSE" }],
    })
    expect(records[1]).toMatchObject({
      nested: { err: { type: "Error", code: "ERR_BAD_RESPONSE" } },
      errors: [{ type: "Error", code: "ERR_BAD_RESPONSE" }],
    })
  })

  it("extracts safe metadata in safeError() including prototype getters, cross-realm errors, and malformed shapes", () => {
    const withNumCode = Object.assign(new TypeError("sensitive details"), { code: 503 })
    expect(safeError(withNumCode)).toEqual({ type: "TypeError", code: "503" })

    const withNaNCode = Object.assign(new Error("bad num"), { code: Number.NaN })
    expect(safeError(withNaNCode)).toEqual({ type: "Error" })

    const withInfinityCode = Object.assign(new Error("inf"), { code: Number.POSITIVE_INFINITY })
    expect(safeError(withInfinityCode)).toEqual({ type: "Error" })

    expect(safeError(new GetterCodeError("secret getter msg"))).toEqual({
      type: "GetterCodeError",
      code: "E_PROTOTYPE_GETTER",
    })

    const nullCtorErr = Object.assign(Object.create(Error.prototype) as Error, { name: "", constructor: undefined })
    expect(safeError(nullCtorErr)).toEqual({ type: "Error" })

    const vmError = vm.runInNewContext('Object.assign(new RangeError("vm secret"), { code: "E_VM" })') as unknown
    expect(safeError(vmError)).toEqual({ type: "RangeError", code: "E_VM" })

    expect(safeError({ name: "CustomError", code: "E_BAD", message: "secret" })).toEqual({
      type: "CustomError",
      code: "E_BAD",
    })
    expect(safeError({ type: "AlreadySafe", code: "E_SAFE" })).toEqual({
      type: "AlreadySafe",
      code: "E_SAFE",
    })
    expect(safeError("secret error string")).toEqual({ type: "StringError" })
    expect(safeError(null)).toEqual({ type: "UnknownError" })
    expect(safeError(42)).toEqual({ type: "UnknownError" })
  })

  it("preserves cycle-safe, depth-capped sanitized Error.cause chains in safeError()", () => {
    const rootCause = Object.assign(new TypeError("postgres://user:SECRET@db/prod"), { code: "ECONNREFUSED" })
    const midErr = Object.assign(new Error("query failed: SECRET_SQL", { cause: rootCause }), { code: "E_QUERY" })
    const topErr = Object.assign(new Error("request failed", { cause: midErr }), { code: "E_HTTP" })

    const sanitized = safeError(topErr)
    expect(sanitized).toEqual({
      type: "Error",
      code: "E_HTTP",
      cause: {
        type: "Error",
        code: "E_QUERY",
        cause: {
          type: "TypeError",
          code: "ECONNREFUSED",
        },
      },
    })
    expect(JSON.stringify(sanitized)).not.toContain("SECRET")

    // String and plain-object causes are sanitized without leaking secrets; null/undefined causes are omitted.
    expect(safeError(new Error("outer", { cause: "secret://token" }))).toEqual({
      type: "Error",
      cause: { type: "StringError" },
    })
    expect(safeError(new Error("outer", { cause: { name: "PgError", code: "28P01", message: "secret" } }))).toEqual({
      type: "Error",
      cause: { type: "PgError", code: "28P01" },
    })
    expect(safeError(new Error("no cause", { cause: null }))).toEqual({ type: "Error" })

    // Throwing cause getters never break safeError().
    const throwingCauseErr = new Error("outer")
    Object.defineProperty(throwingCauseErr, "cause", {
      get() {
        throw new Error("getter exploded")
      },
    })
    expect(safeError(throwingCauseErr)).toEqual({ type: "Error" })

    // Cyclic cause chains terminate cleanly.
    const cyclicA = new Error("a") as Error & { cause?: unknown }
    const cyclicB = new Error("b", { cause: cyclicA })
    cyclicA.cause = cyclicB
    expect(safeError(cyclicA)).toEqual({
      type: "Error",
      cause: { type: "Error" },
    })

    // Depth is capped at 5 nested causes.
    let chain = Object.assign(new Error("leaf"), { code: "L6" })
    for (let i = 5; i >= 0; i -= 1) {
      chain = Object.assign(new Error(`level-${i}`, { cause: chain }), { code: `L${i}` })
    }
    const capped = safeError(chain)
    expect(capped.code).toBe("L0")
    expect(capped.cause?.cause?.cause?.cause?.cause?.code).toBe("L5")
    expect(capped.cause?.cause?.cause?.cause?.cause?.cause).toBeUndefined()
  })

  it("preserves null prototypes and safe __proto__ data properties in sanitizeSafeValue()", () => {
    const nullProto = Object.create(null) as Record<string, unknown>
    const err = Object.assign(new Error("secret://proto"), { code: "E_PROTO" })
    Object.defineProperty(nullProto, "__proto__", {
      value: err,
      writable: true,
      enumerable: true,
      configurable: true,
    })
    nullProto.ok = true

    const sanitized = sanitizeSafeValue(nullProto) as Record<string, unknown>
    expect(Object.getPrototypeOf(sanitized)).toBeNull()
    expect(Object.hasOwn(sanitized, "__proto__")).toBe(true)
    expect(sanitized["__proto__"]).toEqual({ type: "Error", code: "E_PROTO" })
    expect(sanitized.ok).toBe(true)

    const standardProto: Record<string, unknown> = {}
    Object.defineProperty(standardProto, "__proto__", {
      value: err,
      writable: true,
      enumerable: true,
      configurable: true,
    })
    const sanitizedStandard = sanitizeSafeValue(standardProto) as Record<string, unknown>
    expect(Object.getPrototypeOf(sanitizedStandard)).toBe(Object.prototype)
    expect(Object.hasOwn(sanitizedStandard, "__proto__")).toBe(true)
    expect(sanitizedStandard["__proto__"]).toEqual({ type: "Error", code: "E_PROTO" })
    expect(JSON.stringify(sanitizedStandard)).not.toContain("secret://proto")
  })

  it("safely wraps runtime primitives, null, arrays, and built-in value objects without corrupting JSON output", () => {
    const { logger, records } = createMemoryLogger()
    const stamp = new Date("2025-01-01T00:00:00.000Z")

    logger.info("string value", "raw-string" as unknown as Record<string, unknown>)
    logger.info("number value", 123 as unknown as Record<string, unknown>)
    logger.info("boolean value", false as unknown as Record<string, unknown>)
    logger.info("null value", null as unknown as Record<string, unknown>)
    logger.info("array value", [1, 2, 3] as unknown as Record<string, unknown>)
    logger.info("date value", stamp as unknown as Record<string, unknown>)
    logger.info("regexp value", /abc/i as unknown as Record<string, unknown>)
    logger.info("map value", new Map([["k", "v"]]) as unknown as Record<string, unknown>)

    expect(records).toHaveLength(8)
    expect(records[0]).toMatchObject({ message: "string value", value: "raw-string" })
    expect(records[1]).toMatchObject({ message: "number value", value: 123 })
    expect(records[2]).toMatchObject({ message: "boolean value", value: false })
    expect(records[3]).toMatchObject({ message: "null value", value: null })
    expect(records[4]).toMatchObject({ message: "array value", value: [1, 2, 3] })
    expect(records[5]).toMatchObject({ message: "date value", value: "2025-01-01T00:00:00.000Z" })
    expect(records[6]).toHaveProperty("value")
    expect(records[7]).toHaveProperty("value")
  })
})
