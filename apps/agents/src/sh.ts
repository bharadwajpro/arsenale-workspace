/** Run a command and return what it prints. Throws with its error output when it fails. */
export async function sh(cmd: string[], opts: { cwd?: string; input?: string } = {}) {
  // Commands here can run other people's code (git hooks): keep the workspace token away from them.
  const { ARSENALE_TOKEN: _, ...env } = process.env;
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env, stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed (exit ${code}): ${(stderr || stdout).trim().slice(-2000)}`);
  return stdout.trim();
}
