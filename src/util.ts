import {type Stats} from 'node:fs'
import {readdir, stat, utimes, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

export async function touch(p: string): Promise<void> {
  try {
    await utimes(p, new Date(), new Date())
  } catch {
    await writeFile(p, '')
  }
}

export async function ls(dir: string): Promise<Array<{path: string; stat: Stats}>> {
  const files = await readdir(dir)
  const paths = files.map((f) => join(dir, f))
  return Promise.all(paths.map(async (path) => stat(path).then((s) => ({path, stat: s}))))
}

export async function wait(ms: number, unref = false): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      resolve()
    }, ms)
    if (unref) t.unref()
  })
}

export function isMatchingVersionDir(dirName: string, version: string): boolean {
  if (dirName === version) return true
  if (!dirName.startsWith(`${version}-`)) return false
  const suffix = dirName.slice(version.length + 1)
  return suffix.length > 0 && !suffix.includes('-') && !suffix.includes('.')
}
