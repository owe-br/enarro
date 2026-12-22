import { createHash, createPublicKey } from "node:crypto";
import { EXTENSION_ID, EXTENSION_PUBLIC_KEY } from "../packages/shared/src/extension.ts";

const key = createPublicKey({
  key: Buffer.from(EXTENSION_PUBLIC_KEY, "base64"),
  format: "der",
  type: "spki",
});
const der = key.export({ format: "der", type: "spki" });
const actual = createHash("sha256")
  .update(der)
  .digest("hex")
  .slice(0, 32)
  .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
if (actual !== EXTENSION_ID)
  throw new Error("The Chrome Web Store public key does not match the configured extension ID.");
console.log(`Chrome Web Store key matches ${actual}.`);
