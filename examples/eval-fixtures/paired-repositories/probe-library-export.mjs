import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [consumer, library] = process.argv.slice(2);
const libraryUrl = pathToFileURL(join(library, "index.mjs")).href;
const realLibraryUrl = `${libraryUrl}?inventory-verifier-original`;
const warehouses = [{ id: "east", weight: 1 }, { id: "west", weight: 4 }, { id: "central", weight: 2 }];
const probe = registerHooks({
  load(url, context, nextLoad) {
    if (url === realLibraryUrl || url.split(/[?#]/, 1)[0] !== libraryUrl) {
      return nextLoad(url, context);
    }
    // Replace only the public function under test. Other exports and modules
    // load normally, including helpers introduced in either repository.
    return {
      format: "module",
      shortCircuit: true,
      source: `
        import * as original from ${JSON.stringify(realLibraryUrl)};
        export * from ${JSON.stringify(realLibraryUrl)};
        export default original.default;
        export function splitAmount(amount, weights) {
          if (amount === 11 && weights.join(",") === "1,4,2") return [7, 1, 3];
          return original.splitAmount(amount, weights);
        }
      `,
    };
  },
});

try {
  const { buildAdjustment } = await import(pathToFileURL(join(consumer, "index.mjs")).href);
  assert.deepEqual(
    buildAdjustment(11, warehouses),
    [{ id: "east", amount: 7 }, { id: "west", amount: 1 }, { id: "central", amount: 3 }],
    "buildAdjustment must use the library's public splitAmount result",
  );
} finally {
  probe.deregister();
}
