import test from "node:test";
import assert from "node:assert/strict";
import { savedRelativePath } from "../src/lib/download.js";

test("savedRelativePath: o nome que o navegador deu, na pasta pedida", () => {
  assert.equal(savedRelativePath("Dither/a.txt", "/home/u/Downloads/Dither/a (1).txt"), "Dither/a (1).txt");
  assert.equal(savedRelativePath("Dither/a.txt", "C:\\Users\\u\\Downloads\\Dither\\a.txt"), "Dither/a.txt");
  assert.equal(savedRelativePath("a.txt", "/home/u/Downloads/a (2).txt"), "a (2).txt");
  assert.equal(savedRelativePath("a.txt", undefined), null);
  assert.equal(savedRelativePath("a.txt", ""), null);
});
