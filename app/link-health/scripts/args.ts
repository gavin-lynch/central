/** `--name=value` from the command line, or the fallback. */
export function arg(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((value) => value.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

/** A bare switch like `--no-sync` (or `--name=value`). */
export function flag(name: string): boolean {
  return process.argv.includes(`--${name}`) || arg(name) !== undefined;
}
