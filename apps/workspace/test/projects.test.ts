import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { workspace } from "./helpers";

test("projects are added with a directory that exists, listed and removed", async () => {
  const w = await workspace();
  const { as } = await w.setup();
  const dir = mkdtempSync(join(tmpdir(), "arsenale-project-"));
  const add = (body: unknown) => w.call("POST", "/api/projects", { as, body });

  expect((await w.call("GET", "/api/projects", { as })).data).toEqual([]);
  expect((await add({ name: " My app / web ", directory: `${dir}/` })).data).toEqual({ name: "My app / web", directory: dir });
  expect((await add({ name: "my APP / web", directory: dir })).status).toBe(409);
  expect((await w.call("GET", "/api/projects", { as })).data).toEqual([{ name: "My app / web", directory: dir }]);

  expect((await w.call("DELETE", `/api/projects/${encodeURIComponent("My app / web")}`, { as })).status).toBe(200);
  expect((await w.call("DELETE", "/api/projects/nope", { as })).status).toBe(404);
  expect((await w.call("DELETE", "/api/projects/%E0%A4%A", { as })).status).toBe(404);
  expect((await w.call("GET", "/api/projects", { as })).data).toEqual([]);
});

test("directories that don't name one project are refused, and so is anyone not signed in", async () => {
  const w = await workspace();
  const { as } = await w.setup();
  const file = join(mkdtempSync(join(tmpdir(), "arsenale-project-")), "file");
  writeFileSync(file, "");
  for (const directory of [undefined, "", "relative/path", "/", "~", homedir(), "/no/such/directory", file]) {
    expect((await w.call("POST", "/api/projects", { as, body: { name: "x", directory } })).status).toBe(400);
  }
  const create = { name: "new", directory: "/no/such/directory", create: true };
  expect((await w.call("POST", "/api/projects", { as, body: create })).status).toBe(201);
  expect((await w.call("POST", "/api/projects", { as, body: { ...create, name: "f", directory: file } })).status).toBe(400);
  expect((await w.call("GET", "/api/projects")).status).toBe(401);
  expect((await w.call("POST", "/api/projects", { body: { name: "x", directory: tmpdir() } })).status).toBe(401);
});
