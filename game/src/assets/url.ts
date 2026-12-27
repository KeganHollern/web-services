// Addresses of the files in `public/`. The game can live in a folder of a
// website (`vite build --base=/armistice/`), and Vite only corrects the
// addresses it can see: those in index.html and of imported files. One written
// as text in the code has to go through here.

/** The address of a file in `public/`, e.g. `publicUrl('fonts/a.woff2')`. */
export function publicUrl(path: string): string {
  return `${import.meta.env.BASE_URL}${path}`;
}
