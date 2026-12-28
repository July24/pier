/**
 * What changed in a shared checkout while a worker ran. `git diff HEAD` also lists everything that was
 * uncommitted before the worker started, so a read-only task looked as if it had edited files.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

type RunGit = (cwd: string, args: string[]) => Promise<string | null>;

export interface CheckoutState {
  readonly root: string;
  readonly head: string;
  /** Repo-relative path of every uncommitted file → its size and mtime ('' = deleted). */
  readonly files: ReadonlyMap<string, string>;
}

/** Paths of `git status --porcelain -z`; a rename or copy also names its source in the next field. */
export function parseStatusPaths(out: string): string[] {
  const fields = out.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.length < 4) continue;
    paths.push(field.slice(3));
    if (/[RC]/.test(field.slice(0, 2)) && fields[i + 1]) paths.push(fields[++i]!);
  }
  return paths;
}

/** Null when git cannot answer: not a repository, no commit yet, or a timeout. */
export async function readCheckout(cwd: string, runGit: RunGit): Promise<CheckoutState | null> {
  const [where, status] = await Promise.all([
    runGit(cwd, ['rev-parse', '--show-toplevel', 'HEAD']),
    // No optional locks: a refresh of the index must not collide with a commit made meanwhile.
    runGit(cwd, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=all']),
  ]);
  const [root, head] = (where ?? '').split(/\r?\n/);
  if (!root || !head || status === null) return null;
  const files = await Promise.all(parseStatusPaths(status).map(async (path): Promise<[string, string]> => {
    const stat = await lstat(join(root, path)).catch(() => null);
    return [path, stat ? `${stat.size}:${stat.mtimeMs}` : ''];
  }));
  return { root, head, files: new Map(files) };
}

export interface RunChanges {
  /** Files written, deleted, committed or put back since `before`, sorted. */
  readonly paths: readonly string[];
  readonly headMoved: boolean;
  /** Uncommitted files that were there before and are untouched. */
  readonly untouched: number;
}

export async function changesSince(before: CheckoutState, cwd: string, runGit: RunGit): Promise<RunChanges | null> {
  const after = await readCheckout(cwd, runGit);
  if (!after || after.root !== before.root) return null;
  const changed = new Set<string>();
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    if (before.files.get(path) !== after.files.get(path)) changed.add(path);
  }
  const headMoved = after.head !== before.head;
  if (headMoved) {
    const committed = await runGit(cwd, ['diff', '--name-only', '-z', '--no-renames', before.head, after.head, '--', before.root]);
    for (const path of (committed ?? '').split('\0')) if (path) changed.add(path);
  }
  const untouched = [...before.files.keys()].filter((path) => !changed.has(path)).length;
  return { paths: [...changed].sort(), headMoved, untouched };
}

const MAX_LISTED = 8;

export function formatRunChanges(changes: RunChanges): string {
  const { paths, headMoved, untouched } = changes;
  const before = untouched > 0 ? `; ${untouched} other uncommitted file(s) were already there` : '';
  if (paths.length === 0) return `git: no file changed in this checkout during the run${headMoved ? ' (HEAD moved)' : ''}${before}`;
  const more = paths.length > MAX_LISTED ? `, +${paths.length - MAX_LISTED} more` : '';
  // The checkout is shared: the master or another worker may have made some of these.
  return `git: ${paths.length} file(s) changed in this checkout during the run (by anyone working in it)${headMoved ? ', HEAD moved' : ''}: ${paths.slice(0, MAX_LISTED).join(', ')}${more}${before}`;
}
