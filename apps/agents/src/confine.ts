/**
 * Claude Code settings that keep a job inside its directory. Shell commands run in Claude Code's
 * sandbox, which the operating system enforces on everything they start; the file tools follow
 * permission rules for the same directory. Nothing outside is asked about: it is refused.
 */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Where package managers download from. People can allow more hosts in ~/.claude/settings.json. */
const REGISTRIES = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "crates.io", "index.crates.io", "static.crates.io", "proxy.golang.org", "sum.golang.org"];

/**
 * Compilers and runtimes installed in the home directory: commands may read them, and nothing else
 * there. A link to a tool can't be followed in the sandbox, so `bins` are where the tools really are.
 */
function toolchains(home: string) {
  const bins: string[] = [];
  const paths = [".bun/bin", ".bun/install/global", ".cargo/bin", ".rustup", "go/bin", ".local/share/uv", ".nvm", ".local/share/pnpm"].map((p) => join(home, p));
  for (const tool of ["node", "bun", "deno", "uv", "uvx", "pnpm", "go"]) {
    const found = Bun.which(tool);
    if (!found?.startsWith(`${home}/`)) continue;
    const real = realpathSync(found);
    paths.push(real);
    if (real !== found) bins.push(dirname(real));
    // node needs the lib directory next to its bin; a shared bin such as ~/.local/bin has no such thing.
    const root = dirname(dirname(real));
    if (tool === "node" && root !== home && root !== join(home, ".local")) paths.push(root);
  }
  return { read: [...new Set(paths)].filter((p) => existsSync(p)), bins: [...new Set(bins)] };
}

export function confine(job: { cwd: string; allow: string[]; deny?: string[]; read?: string[] }, cache: string) {
  // Claude Code can't keep shell commands from reading elsewhere when the path looks like a pattern.
  if (/[*?[\]{}]/.test(job.cwd)) throw new Error(`agents can't be confined to a directory with any of * ? [ ] { } in its path: ${job.cwd}`);
  const caches = { BUN_INSTALL_CACHE_DIR: "bun", npm_config_cache: "npm", YARN_CACHE_FOLDER: "yarn", UV_CACHE_DIR: "uv", PIP_CACHE_DIR: "pip", CARGO_HOME: "cargo", GOMODCACHE: "gomod", GOCACHE: "go" };
  const env = Object.fromEntries(Object.entries(caches).map(([name, dir]) => [name, join(cache, dir)]));
  for (const dir of Object.values(env)) mkdirSync(dir, { recursive: true }); // one that doesn't exist can't be written to
  const tools = toolchains(homedir());
  return {
    env: { ...env, PATH: [...tools.bins, process.env.PATH].join(":") },
    permissions: {
      defaultMode: "dontAsk",
      blockReadsOutsideWorkingDirectories: true,
      allow: job.allow,
      deny: job.deny ?? [],
      additionalDirectories: job.read ?? [],
    },
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        allowRead: tools.read,
        allowWrite: [cache],
        // The builder runs git here afterwards, outside the sandbox: nothing may be left for it to trip over.
        denyWrite: [join(job.cwd, ".git")],
      },
      network: { strictAllowlist: true, allowedDomains: REGISTRIES },
    },
  };
}
