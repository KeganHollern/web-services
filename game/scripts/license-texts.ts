// Writes `licenses.txt`: the full licence texts of all software and fonts the game
// ships, taken from `node_modules` and `public/`. Their licences ask for that. The
// list is `src/content/software/origin.ts`.
//
// As a Vite plugin it adds the file to every build, serves it in the dev server, and
// stops the build if a package ends up in it that isn't in the list.

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Plugin } from 'vite';

import { LICENSE_TEXTS, SOFTWARE, type Software } from '../src/content/software/origin.ts';
import { GAME_NAME } from '../src/content/text/game.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

type Manifest = {
  readonly version: string;
  readonly license?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
};

export const manifestOf = (folder: string): Manifest =>
  JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Manifest;

/** Looks where Node would: in every `node_modules` from here up. */
function findPackage(name: string, from: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const at = join(dir, 'node_modules', name);
    if (existsSync(at)) return realpathSync(at);
    if (dirname(dir) === dir) return null;
  }
}

/** The folders of everything the game depends on, and of what that depends on. */
export function installedPackages(): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const visit = (from: string): void => {
    for (const name of Object.keys(manifestOf(from).dependencies ?? {})) {
      const folder = findPackage(name, from);
      if (folder === null || found.has(name)) continue;
      found.set(name, folder);
      visit(folder);
    }
  };
  visit(ROOT);
  return found;
}

/** The package's licence file, or the end of its README if the licence stands there. */
export function licenceText(folder: string): string {
  const file = readdirSync(folder).find((name) =>
    /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(name),
  );
  if (file !== undefined) return readFileSync(join(folder, file), 'utf8').trim();
  const readme = join(folder, 'README.md');
  const text = existsSync(readme) ? readFileSync(readme, 'utf8') : '';
  const heading = /^licen[cs]e.*\n[-=]+\n/im.exec(text);
  if (heading === null) throw new Error(`No licence text in ${folder}`);
  return text.slice(heading.index + heading[0].length).trim();
}

/** The comment at the top of a file, without the slashes. */
function openingComment(file: string): string {
  const lines = readFileSync(file, 'utf8').split('\n');
  const end = lines.findIndex((line) => line.trim() !== '' && !line.startsWith('//'));
  return lines
    .slice(0, end)
    .map((line) => line.replace(/^\/\/ ?/, ''))
    .join('\n')
    .trim();
}

function textsOf(software: Software, packages: ReadonlyMap<string, string>): readonly string[] {
  if ('text' in software) return [readFileSync(join(ROOT, software.text), 'utf8').trim()];
  const folderOf = (name: string): string => {
    const folder = packages.get(name);
    if (folder === undefined) throw new Error(`${name} is credited but not installed`);
    return folder;
  };
  // Packages by the same maker often share one text.
  const byText = new Map<string, string[]>();
  for (const name of software.packages) {
    const folder = folderOf(name);
    const text = licenceText(folder);
    byText.set(text, [...(byText.get(text) ?? []), `${name} ${manifestOf(folder).version}`]);
  }
  const notices = (software.notices ?? []).map((path) => {
    const name = software.packages.find((p) => path.startsWith(`${p}/`));
    if (name === undefined) throw new Error(`${path} is in none of the packages`);
    return `In ${path}:\n\n${openingComment(join(folderOf(name), path.slice(name.length)))}`;
  });
  return [...[...byText].map(([text, names]) => `${names.join(', ')}\n\n${text}`), ...notices];
}

export function licenseTexts(): string {
  const packages = installedPackages();
  const line = '='.repeat(80);
  const parts = SOFTWARE.map((software) =>
    [
      line,
      `${software.title}, ${software.maker}`,
      `${software.licence}, ${software.source}`,
      line,
      '',
      textsOf(software, packages).join('\n\n'),
    ].join('\n'),
  );
  // The mark at the start tells a browser that the names are in UTF-8.
  return `\ufeffSoftware and fonts in ${GAME_NAME}, and their licenses\n\n${parts.join('\n\n\n')}\n`;
}

/** Names of the packages among these module ids that nobody has credited. */
export function uncreditedPackages(moduleIds: Iterable<string>): readonly string[] {
  const credited = new Set(SOFTWARE.flatMap((s) => ('packages' in s ? s.packages : [])));
  const names = new Set<string>();
  for (const id of moduleIds) {
    const name = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id.replaceAll('\\', '/'))?.[1];
    if (name !== undefined && !credited.has(name)) names.add(name);
  }
  return [...names].sort();
}

export function licenseTextsPlugin(): Plugin {
  return {
    name: 'license-texts',
    configureServer(server): void {
      server.middlewares.use(`${server.config.base}${LICENSE_TEXTS}`, (_request, response) => {
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        response.end(licenseTexts());
      });
    },
    generateBundle(_options, bundle): void {
      const chunks = Object.values(bundle).filter((file) => file.type === 'chunk');
      const missing = uncreditedPackages(chunks.flatMap((chunk) => Object.keys(chunk.modules)));
      if (missing.length > 0) {
        this.error(
          `No credit for ${missing.join(', ')}. Add it to src/content/software/origin.ts.`,
        );
      }
      this.emitFile({ type: 'asset', fileName: LICENSE_TEXTS, source: licenseTexts() });
    },
  };
}
