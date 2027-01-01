import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { confine } from "../src/confine";

test("a job can't ask its way out of its directory", () => {
  const cache = mkdtempSync(join(tmpdir(), "arsenale-cache-"));
  const s = confine({ cwd: "/work/app", allow: ["Bash"] }, cache);
  expect(s.permissions).toMatchObject({ defaultMode: "dontAsk", blockReadsOutsideWorkingDirectories: true });
  expect(s.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { strictAllowlist: true } });
  expect(s.sandbox.filesystem.allowWrite).toEqual([cache]);
  expect(s.sandbox.filesystem.denyWrite).toEqual(["/work/app/.git"]);
  expect(s.sandbox.filesystem.allowRead).not.toContain(homedir());
  expect(s.sandbox.filesystem.allowRead).not.toContain(join(homedir(), ".local"));
  const { PATH, ...caches } = s.env as Record<string, string>;
  expect(PATH).toEndWith(process.env.PATH!);
  expect(Object.values(caches).every((d) => d.startsWith(cache) && existsSync(d))).toBe(true);
  expect(() => confine({ cwd: "/work/[app]", allow: [] }, cache)).toThrow("can't be confined");
});
