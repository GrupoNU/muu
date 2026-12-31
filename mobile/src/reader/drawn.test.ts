import { MemoryFiles } from "../test/files";
import { Drawn } from "./drawn";

it("what arrives after leaving goes too, and nothing goes before", async () => {
  const files = new MemoryFiles();
  const drawn = new Drawn(files);
  for (const path of ["s1/a/x", "s1/b/y"]) await files.write(path, new Uint8Array(1), false);
  drawn.enter();
  drawn.add("s1/a/x");
  expect(files.paths()).toHaveLength(2);
  drawn.leave();
  expect(files.paths()).toEqual(["s1/b/y"]);
  drawn.add("s1/b/y");
  expect(files.paths()).toEqual([]);
});
