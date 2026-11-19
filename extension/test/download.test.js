import test from "node:test";
import assert from "node:assert/strict";
import { savedRelativePath } from "../src/lib/download.js";

test("savedRelativePath: o nome que o navegador deu, na pasta pedida", () => {
  assert.equal(savedRelativePath("MeetWhisper/a.txt", "/home/u/Downloads/MeetWhisper/a (1).txt"), "MeetWhisper/a (1).txt");
  assert.equal(savedRelativePath("MeetWhisper/a.txt", "C:\\Users\\u\\Downloads\\MeetWhisper\\a.txt"), "MeetWhisper/a.txt");
  assert.equal(savedRelativePath("a.txt", "/home/u/Downloads/a (2).txt"), "a (2).txt");
  assert.equal(savedRelativePath("a.txt", undefined), null);
  assert.equal(savedRelativePath("a.txt", ""), null);
});
