import test from "node:test";
import assert from "node:assert/strict";
import { readFileAsText } from "../app/src/data/export.js";

test("file size is rejected before File.text allocates the body", async () => {
  let read = false;
  const file = { size: 101, text: async () => { read = true; return "x".repeat(101); } };
  await assert.rejects(() => readFileAsText(file, { maximumBytes: 100, label: "Import file" }), /current limit/);
  assert.equal(read, false);
});

test("decoded byte limit catches inconsistent file metadata", async () => {
  const file = { size: 1, text: async () => "é".repeat(100) };
  await assert.rejects(() => readFileAsText(file, { maximumBytes: 100 }), /decoded-text limit/);
});
