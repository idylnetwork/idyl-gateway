// One at a time (ST19): opening, changing and deleting a project, and putting a finished video into one from outside. No imports: the erasing of
// everything waits here too, also where the editor cannot load.
let last = Promise.resolve();
export function alone(fn) {
  const now = last.then(fn);
  last = now.catch(() => {});
  return now;
}
