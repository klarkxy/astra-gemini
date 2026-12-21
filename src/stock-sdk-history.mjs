import { createHash } from "node:crypto";
import fs from "node:fs";

// SHA-256 of git show <commit>:sdks/global/<name>.mjs, including the last stock
// copies that shared the source tree with user modules before data separation.
const maxStockBytes = 7356; // Largest known blob with CRLF line endings.
const stock = new Map([
  ["fs_read", [
    "d324a408e845407ddd1ee55c467bff571e41f3000a703517b6d45f819d97787a", // c653def
  ]],
  ["git", [
    "6151e6dd4d439b4c9bbeae79b851ce6b8e161e2e3c924bcd4ddbc4b5e60b7317", // c653def
    "9eb5b04f56a6e8f56e45d32ee5cad172fc6f14626baad51b6ac3b0d96a6782b5", // 4e34849
  ]],
  ["http", [
    "65c370e1f1a70f0c2008454465bebcc96b5156272da8e5def39891d767320d45", // c653def
  ]],
  ["npm", [
    "9b8a8b3f1da6eb3f0dc95e915663a711721209ea03872c72c26769f324b26952", // c653def
    "43091c5a90266d79662d48de6f30b1314bc850b3e8d091fe33ad4ec9052c8799", // 7b808fb
    "313e1ac8496654426b8810825f01cad8915c58d3d00780ce4ba789d56c0463f1", // 4e34849
    "aabeeea74d0704701065af32f336bcaecdf2d2d54bface2b664defd4b8af7911", // 4085c4e
  ]],
  ["pnpm", [
    "991ed889af26faa3991c70795e568e1d8cae74fb0d2b398fc9eadf2d3ab6734e", // c653def
    "4613ad6320b2f1ebd931afe237e8088a8511271dda8d567fdadeb1e165725cf5", // 7b808fb
    "6b39b3faa22132f2caf894a4200bb58a9ac4f1cf9aceb10a75f6302d7edb375b", // 4085c4e
  ]],
  ["python", [
    "4f1992007a63860d0893de109281ddb1ad481f590940076b3a1fcd5fc8ae53df", // c653def
  ]],
  ["worktree", [
    "a7771ce320c942e9b5f53d2a1c5b82448cfc393dbfaa7ae6f0af1c8764b8a6b3", // c653def
  ]],
  ["cargo", [
    "90df9df120e26f867d381ed6a04a6f0dc528fcce5c3c5efad798e9b23a69ff0c", // 4e34849
  ]],
  ["go", [
    "8b717f205039f05169275eb2ff77787028d33b581c9bbcd381850022302026e1", // 4e34849
  ]],
]);

export function isStockSdk(file, name) {
  const hashes = stock.get(name);
  if (!hashes || fs.statSync(file).size > maxStockBytes) return false;
  const text = fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  return hashes.includes(createHash("sha256").update(text).digest("hex"));
}
