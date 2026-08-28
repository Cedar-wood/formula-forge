import * as assert from "node:assert/strict";
import test from "node:test";
import { withFormulaCredentialMutation } from "../src/services/formula/credentialMutation";

test("serializes credential mutations across preferences controllers", async () => {
  const firstEntered = deferred<void>();
  const releaseFirst = deferred<void>();
  const events: string[] = [];

  const first = withFormulaCredentialMutation(
    "formula-forge:provider:shared",
    async () => {
      events.push("first-enter");
      firstEntered.resolve();
      await releaseFirst.promise;
      events.push("first-exit");
    },
  );
  await firstEntered.promise;
  const second = withFormulaCredentialMutation(
    "formula-forge:provider:shared",
    async () => {
      events.push("second-enter");
    },
  );
  await Promise.resolve();

  assert.deepEqual(events, ["first-enter"]);
  releaseFirst.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first-enter", "first-exit", "second-enter"]);
});

function deferred<Value>(): {
  promise: Promise<Value>;
  resolve(value: Value): void;
} {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}
