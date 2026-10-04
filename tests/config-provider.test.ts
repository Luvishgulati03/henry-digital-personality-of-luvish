import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { tempDir } from "./tmp.ts";

function withProvider<T>(value: string | undefined, run: () => T): T {
  const keys = ["HENRY_PROVIDER", "LAVU_PROVIDER"] as const;
  const saved = keys.map((k) => process.env[k]);
  for (const k of keys) delete process.env[k];
  if (value !== undefined) process.env.HENRY_PROVIDER = value;
  try {
    return run();
  } finally {
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }
}

test("provider defaults to claude when HENRY_PROVIDER is unset", () => {
  withProvider(undefined, () => {
    assert.equal(loadConfig(tempDir("henry-config-provider-")).provider, "claude");
  });
});

test("HENRY_PROVIDER=codex still selects codex", () => {
  withProvider("codex", () => {
    assert.equal(loadConfig(tempDir("henry-config-provider-")).provider, "codex");
  });
});

test("HENRY_PROVIDER=claude selects claude and unknown values fall back to claude", () => {
  withProvider("claude", () => {
    assert.equal(loadConfig(tempDir("henry-config-provider-")).provider, "claude");
  });
  withProvider("nonsense", () => {
    assert.equal(loadConfig(tempDir("henry-config-provider-")).provider, "claude");
  });
});
