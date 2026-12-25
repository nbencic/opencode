import { describe, expect, test } from "bun:test"
import { Vault } from "@opencode/core/session/vault"

type Envelope = Parameters<typeof Vault.open>[2]
type KdfParams = Parameters<typeof Vault.deriveKey>[2]

const fastKdf: KdfParams = { memory: 1024, passes: 1, parallelism: 1 }

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex")
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"))
const bytes = (...values: number[]) => Uint8Array.from(values)
const textBytes = (value: string) => new Uint8Array(Buffer.from(value, "utf8"))

const expectTag = (fn: () => unknown, tag: string) => {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, "expected function to throw").toBeDefined()
  expect((caught as { _tag?: string })._tag).toBe(tag)
}

const flipped = (input: Uint8Array, index = input.length - 1) => {
  const copy = Uint8Array.from(input)
  const at = index < 0 ? copy.length + index : index
  copy[at] = copy[at]! ^ 0x01
  return copy
}

const tamper = (envelope: Envelope, field: "nonce" | "ciphertext", index = -1): Envelope => ({
  ...envelope,
  [field]: b64(flipped(unb64(envelope[field]), index)),
})

const sampleEnvelope = (): Envelope => {
  const dek = new Uint8Array(32).fill(11)
  return Vault.seal(dek, Vault.aad.metadata("session-1"), "payload")
}

describe("Vault constants and AAD", () => {
  test("exposes the documented constants", () =>
    expect(Vault.KDF_DEFAULTS).toEqual({ memory: 65536, passes: 3, parallelism: 1 }),
  )

  test("uses the exact constants for byte sizes", () => {
    expect(Vault.SALT_BYTES).toBe(16)
    expect(Vault.DEK_BYTES).toBe(32)
    expect(Vault.NONCE_BYTES).toBe(12)
    expect(Vault.TAG_BYTES).toBe(16)
  })

  test("builds exact AAD context strings", () => {
    expect(Vault.aad.vault("abc-123")).toBe("private-session:abc-123:vault")
    expect(Vault.aad.metadata("abc-123")).toBe("private-session:abc-123:metadata")
    expect(Vault.aad.message("abc-123", "msg-9")).toBe("private-session:abc-123:message:msg-9")
  })
})

describe("Vault.deriveKey", () => {
  test("matches the Argon2id known-answer vector (1024, 1, 1)", () => {
    const derived = Vault.deriveKey("correct horse battery staple", textBytes("0123456789abcdef"), {
      memory: 1024,
      passes: 1,
      parallelism: 1,
    })
    expect(derived.length).toBe(32)
    expect(hex(derived)).toBe("6b34cbba390ae79349880134fc8e9d579addbd6f0c5e62c497218691d2e7b970")
  })

  test("matches the Argon2id known-answer vector (65536, 3, 1)", () => {
    const derived = Vault.deriveKey("correct horse battery staple", textBytes("0123456789abcdef"), {
      memory: 65536,
      passes: 3,
      parallelism: 1,
    })
    expect(derived.length).toBe(32)
    expect(hex(derived)).toBe("94c86f541abdb3d9aabfea59aa03963549483e9c0b1a79336e76b54cee6c917e")
  })

  test("rejects a salt that is not exactly 16 bytes", () => {
    expectTag(() => Vault.deriveKey("pw", new Uint8Array(15), fastKdf), "Vault.FormatError")
    expectTag(() => Vault.deriveKey("pw", new Uint8Array(17), fastKdf), "Vault.FormatError")
    expectTag(() => Vault.deriveKey("pw", new Uint8Array(0), fastKdf), "Vault.FormatError")
  })

  test("rejects non-positive or non-integer KDF parameters", () => {
    const salt = textBytes("0123456789abcdef")
    for (const params of [
      { memory: 0, passes: 1, parallelism: 1 },
      { memory: 1024, passes: 0, parallelism: 1 },
      { memory: 1024, passes: 1, parallelism: 0 },
      { memory: -1, passes: 1, parallelism: 1 },
      { memory: 1024, passes: -2, parallelism: 1 },
      { memory: 1024, passes: 1, parallelism: -1 },
      { memory: 1.5, passes: 1, parallelism: 1 },
      { memory: 1024, passes: 1.5, parallelism: 1 },
      { memory: 1024, passes: 1, parallelism: 1.5 },
    ]) {
      expectTag(() => Vault.deriveKey("pw", salt, params), "Vault.FormatError")
    }
  })
})

describe("Vault.createKeySlot", () => {
  test("applies defaults, generates salt and DEK, and the returned DEK unwraps", () => {
    const { keySlot, dek } = Vault.createKeySlot("session-defaults", "correct horse battery staple")
    expect(keySlot.v).toBe(1)
    expect(keySlot.alg).toBe("argon2id")
    expect(keySlot.params).toEqual(Vault.KDF_DEFAULTS)
    expect(unb64(keySlot.salt).length).toBe(Vault.SALT_BYTES)
    expect(keySlot.dek.v).toBe(1)
    expect(keySlot.dek.alg).toBe("aes-256-gcm")
    expect(unb64(keySlot.dek.nonce).length).toBe(Vault.NONCE_BYTES)
    expect(unb64(keySlot.dek.ciphertext).length).toBeGreaterThanOrEqual(Vault.TAG_BYTES)
    expect(dek.length).toBe(Vault.DEK_BYTES)
    const unwrapped = Vault.unwrapKeySlot("session-defaults", keySlot, "correct horse battery staple")
    expect(unwrapped).toEqual(dek)
  })

  test("merges partial params over the defaults", () => {
    const { keySlot } = Vault.createKeySlot("session-partial", "pw", { params: { memory: 1024 } })
    expect(keySlot.params).toEqual({ memory: 1024, passes: Vault.KDF_DEFAULTS.passes, parallelism: Vault.KDF_DEFAULTS.parallelism })
  })

  test("honors explicit salt, DEK, and KDF params", () => {
    const salt = new Uint8Array(16).fill(3)
    const dek = new Uint8Array(32).fill(9)
    const { keySlot, dek: returned } = Vault.createKeySlot("session-explicit", "pw", {
      params: fastKdf,
      salt,
      dek,
    })
    expect(keySlot.params).toEqual(fastKdf)
    expect(unb64(keySlot.salt)).toEqual(salt)
    expect(returned).toEqual(dek)
    expect(Vault.unwrapKeySlot("session-explicit", keySlot, "pw")).toEqual(dek)
  })

  test("rejects wrong salt and DEK lengths", () => {
    expectTag(
      () => Vault.createKeySlot("s", "pw", { params: fastKdf, salt: new Uint8Array(15) }),
      "Vault.FormatError",
    )
    expectTag(
      () => Vault.createKeySlot("s", "pw", { params: fastKdf, salt: new Uint8Array(17) }),
      "Vault.FormatError",
    )
    expectTag(
      () => Vault.createKeySlot("s", "pw", { params: fastKdf, dek: new Uint8Array(31) }),
      "Vault.FormatError",
    )
    expectTag(
      () => Vault.createKeySlot("s", "pw", { params: fastKdf, dek: new Uint8Array(33) }),
      "Vault.FormatError",
    )
  })
})

describe("Vault.unwrapKeySlot", () => {
  test("fails with PasswordError on wrong password or session id", () => {
    const { keySlot } = Vault.createKeySlot("session-a", "right", { params: fastKdf })
    expectTag(() => Vault.unwrapKeySlot("session-a", keySlot, "wrong"), "Vault.PasswordError")
    expectTag(() => Vault.unwrapKeySlot("session-b", keySlot, "right"), "Vault.PasswordError")
  })

  test("fails with PasswordError on tampered wrapped DEK ciphertext or nonce", () => {
    const { keySlot } = Vault.createKeySlot("session-a", "right", { params: fastKdf })
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, dek: tamper(keySlot.dek, "ciphertext") }, "right"),
      "Vault.PasswordError",
    )
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, dek: tamper(keySlot.dek, "ciphertext", 0) }, "right"),
      "Vault.PasswordError",
    )
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, dek: tamper(keySlot.dek, "nonce") }, "right"),
      "Vault.PasswordError",
    )
  })

  test("fails with PasswordError on tampered keySlot salt or KDF params", () => {
    const { keySlot } = Vault.createKeySlot("session-a", "right", { params: fastKdf })
    const otherSalt = new Uint8Array(16).fill(99)
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, salt: b64(otherSalt) }, "right"),
      "Vault.PasswordError",
    )
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, params: { ...keySlot.params, passes: 2 } }, "right"),
      "Vault.PasswordError",
    )
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, params: { memory: 2048, passes: 1, parallelism: 1 } }, "right"),
      "Vault.PasswordError",
    )
  })

  test("fails with FormatError on malformed keySlot salt or DEK envelope", () => {
    const { keySlot } = Vault.createKeySlot("session-a", "right", { params: fastKdf })
    expectTag(
      () => Vault.unwrapKeySlot("session-a", { ...keySlot, salt: b64(new Uint8Array(15)) }, "right"),
      "Vault.FormatError",
    )
    expectTag(() => Vault.unwrapKeySlot("session-a", { ...keySlot, salt: "!!!not-base64!!!" }, "right"), "Vault.FormatError")
    expectTag(
      () =>
        Vault.unwrapKeySlot(
          "session-a",
          { ...keySlot, dek: { ...keySlot.dek, alg: "aes-128-gcm" as Envelope["alg"] } },
          "right",
        ),
      "Vault.FormatError",
    )
  })
})

describe("Vault.rewrapKeySlot", () => {
  test("keeps the same DEK, invalidates the old password, and accepts the new one", () => {
    const original = Vault.createKeySlot("session-r", "old-password", { params: fastKdf })
    const rewrapped = Vault.rewrapKeySlot("session-r", original.keySlot, "old-password", "new-password")
    expect(Vault.unwrapKeySlot("session-r", rewrapped, "new-password")).toEqual(original.dek)
    expectTag(() => Vault.unwrapKeySlot("session-r", rewrapped, "old-password"), "Vault.PasswordError")
    expect(Vault.unwrapKeySlot("session-r", original.keySlot, "old-password")).toEqual(original.dek)
  })

  test("applies custom new params and salt without mutating the original keySlot", () => {
    const original = Vault.createKeySlot("session-r", "old", { params: fastKdf })
    const snapshot = JSON.parse(JSON.stringify(original.keySlot))
    const newSalt = new Uint8Array(16).fill(0x5a)
    const newParams: KdfParams = { memory: 2048, passes: 2, parallelism: 1 }
    const rewrapped = Vault.rewrapKeySlot("session-r", original.keySlot, "old", "new", {
      params: newParams,
      salt: newSalt,
    })
    expect(rewrapped.params).toEqual(newParams)
    expect(unb64(rewrapped.salt)).toEqual(newSalt)
    expect(rewrapped.salt).not.toBe(original.keySlot.salt)
    expect(Vault.unwrapKeySlot("session-r", rewrapped, "new")).toEqual(original.dek)
    expect(JSON.parse(JSON.stringify(original.keySlot))).toEqual(snapshot)
    expect(original.keySlot).toEqual(snapshot)
  })

  test("merges partial params over the defaults when rewrap params are given", () => {
    const original = Vault.createKeySlot("session-r", "old", { params: fastKdf })
    const rewrapped = Vault.rewrapKeySlot("session-r", original.keySlot, "old", "new", {
      params: { memory: 1024 },
    })
    expect(rewrapped.params).toEqual({ memory: 1024, passes: 3, parallelism: 1 })
    expect(Vault.unwrapKeySlot("session-r", rewrapped, "new")).toEqual(original.dek)
  })

  test("fails with PasswordError on wrong old password and FormatError on bad salt", () => {
    const original = Vault.createKeySlot("session-r", "old", { params: fastKdf })
    expectTag(() => Vault.rewrapKeySlot("session-r", original.keySlot, "wrong", "new"), "Vault.PasswordError")
    expectTag(
      () =>
        Vault.rewrapKeySlot("session-r", original.keySlot, "old", "new", {
          params: fastKdf,
          salt: new Uint8Array(12),
        }),
      "Vault.FormatError",
    )
  })
})

describe("Vault seal/open", () => {
  test("round-trips a string with a distinct envelope per seal", () => {
    const dek = new Uint8Array(32).fill(1)
    const aad = Vault.aad.message("s1", "m1")
    const first = Vault.seal(dek, aad, "hello, private world")
    const second = Vault.seal(dek, aad, "hello, private world")
    expect(first.v).toBe(1)
    expect(first.alg).toBe("aes-256-gcm")
    expect(unb64(first.nonce).length).toBe(Vault.NONCE_BYTES)
    expect(unb64(first.ciphertext).length).toBeGreaterThanOrEqual(Vault.TAG_BYTES)
    expect(first.nonce).not.toBe(second.nonce)
    expect(first.ciphertext).not.toBe(second.ciphertext)
    expect(Vault.openString(dek, aad, first)).toBe("hello, private world")
    expect(new TextDecoder().decode(Vault.open(dek, aad, second))).toBe("hello, private world")
  })

  test("round-trips arbitrary bytes including non-UTF8 values", () => {
    const dek = new Uint8Array(32).fill(2)
    const aad = Vault.aad.metadata("s1")
    const plaintext = bytes(0, 1, 2, 0xff, 0xfe, 0x80, 10, 13)
    const envelope = Vault.seal(dek, aad, plaintext)
    expect(Vault.open(dek, aad, envelope)).toEqual(plaintext)
  })

  test("fails with PasswordError for wrong DEK or wrong AAD", () => {
    const dek = new Uint8Array(32).fill(3)
    const other = new Uint8Array(32).fill(4)
    const envelope = Vault.seal(dek, Vault.aad.metadata("s1"), "secret")
    expect(Vault.openString(dek, Vault.aad.metadata("s1"), envelope)).toBe("secret")
    expectTag(() => Vault.open(dek, Vault.aad.metadata("s2"), envelope), "Vault.PasswordError")
    expectTag(() => Vault.open(dek, Vault.aad.message("s1", "m1"), envelope), "Vault.PasswordError")
    expectTag(() => Vault.open(other, Vault.aad.metadata("s1"), envelope), "Vault.PasswordError")
  })

  test("fails with PasswordError for tampered ciphertext, tag, or nonce", () => {
    const dek = new Uint8Array(32).fill(5)
    const aad = Vault.aad.vault("s1")
    const envelope = Vault.seal(dek, aad, "authenticated")
    expectTag(() => Vault.open(dek, aad, tamper(envelope, "ciphertext", 0)), "Vault.PasswordError")
    expectTag(() => Vault.open(dek, aad, tamper(envelope, "ciphertext", -1)), "Vault.PasswordError")
    expectTag(() => Vault.open(dek, aad, tamper(envelope, "nonce")), "Vault.PasswordError")
  })

  test("rejects bad DEK length when sealing", () => {
    const aad = Vault.aad.metadata("s1")
    expectTag(() => Vault.seal(new Uint8Array(31), aad, "x"), "Vault.FormatError")
    expectTag(() => Vault.seal(new Uint8Array(33), aad, "x"), "Vault.FormatError")
    expectTag(() => Vault.seal(new Uint8Array(0), aad, "x"), "Vault.FormatError")
  })

  test("rejects malformed envelopes with FormatError", () => {
    const dek = new Uint8Array(32).fill(6)
    const aad = Vault.aad.metadata("s1")
    const valid = Vault.seal(dek, aad, "x")
    expectTag(() => Vault.open(dek, aad, { ...valid, v: 2 as Envelope["v"] }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, alg: "aes-128-gcm" as Envelope["alg"] }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, nonce: b64(new Uint8Array(11)) }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, nonce: b64(new Uint8Array(13)) }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, nonce: "!!!not-base64!!!" }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, ciphertext: b64(new Uint8Array(15)) }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, ciphertext: b64(new Uint8Array(0)) }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, ciphertext: "!!!not-base64!!!" }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { ...valid, v: 1.5 as Envelope["v"] }), "Vault.FormatError")
    expectTag(() => Vault.open(dek, aad, { v: 1, alg: "aes-256-gcm" } as Envelope), "Vault.FormatError")
  })
})

describe("Vault JSON helpers", () => {
  test("sealJson/openJson round-trips structured values and openString reads the JSON text", () => {
    const dek = new Uint8Array(32).fill(7)
    const aad = Vault.aad.message("s1", "m1")
    const value = { id: "m1", role: "user", text: "hi ✓", time: 123.5, metadata: { nested: [1, true, null] } }
    const envelope = Vault.sealJson(dek, aad, value)
    expect(Vault.openJson(dek, aad, envelope)).toEqual(value)
    expect(JSON.parse(Vault.openString(dek, aad, envelope))).toEqual(value)
  })

  test("fails with FormatError when openJson encounters unparseable JSON", () => {
    const dek = new Uint8Array(32).fill(8)
    const aad = Vault.aad.metadata("s1")
    const envelope = Vault.seal(dek, aad, "{definitely not json")
    expectTag(() => Vault.openJson(dek, aad, envelope), "Vault.FormatError")
  })
})

describe("Vault encode/decode helpers", () => {
  test("round-trips an Envelope through JSON", () => {
    const envelope = sampleEnvelope()
    const text = Vault.encodeEnvelope(envelope)
    expect(JSON.parse(text)).toEqual(envelope)
    expect(Vault.decodeEnvelope(text)).toEqual(envelope)
  })

  test("rejects malformed Envelope input with FormatError", () => {
    const valid = sampleEnvelope()
    for (const invalid of [
      "",
      "not json",
      "[]",
      "null",
      "{}",
      JSON.stringify({ ...valid, v: 2 }),
      JSON.stringify({ ...valid, alg: "aes-128-gcm" }),
      JSON.stringify({ v: 1, alg: "aes-256-gcm", nonce: valid.nonce }),
      JSON.stringify({ ...valid, v: "1" }),
      JSON.stringify({ ...valid, nonce: 123 }),
    ]) {
      expectTag(() => Vault.decodeEnvelope(invalid), "Vault.FormatError")
    }
  })

  test("round-trips a KeySlot through JSON", () => {
    const { keySlot } = Vault.createKeySlot("session-enc", "pw", { params: fastKdf })
    const text = Vault.encodeKeySlot(keySlot)
    expect(JSON.parse(text)).toEqual(keySlot)
    expect(Vault.decodeKeySlot(text)).toEqual(keySlot)
  })

  test("rejects malformed KeySlot input with FormatError", () => {
    const { keySlot } = Vault.createKeySlot("session-enc", "pw", { params: fastKdf })
    for (const invalid of [
      "",
      "not json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ ...keySlot, v: 2 }),
      JSON.stringify({ ...keySlot, alg: "scrypt" }),
      JSON.stringify({ ...keySlot, salt: 16 }),
      JSON.stringify({ ...keySlot, params: { memory: 1024, passes: 1 } }),
      JSON.stringify({ ...keySlot, params: { memory: "1024", passes: 1, parallelism: 1 } }),
      JSON.stringify({ ...keySlot, params: null }),
      JSON.stringify({ ...keySlot, dek: null }),
      JSON.stringify({ ...keySlot, dek: { ...keySlot.dek, alg: "aes-128-gcm" } }),
    ]) {
      expectTag(() => Vault.decodeKeySlot(invalid), "Vault.FormatError")
    }
  })
})
