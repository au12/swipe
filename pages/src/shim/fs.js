// Rooms are saved the way the server saves them, to a "file" that is really an
// entry in this browser's storage.
const KEY = 'sw.file:';
export default {
  mkdirSync() {},
  writeFileSync: (name, data) => localStorage.setItem(KEY + name, data),
  renameSync(from, to) {
    localStorage.setItem(KEY + to, localStorage.getItem(KEY + from));
    localStorage.removeItem(KEY + from);
  },
  readFileSync(name) {
    const data = localStorage.getItem(KEY + name);
    if (data === null) throw new Error(`No such file: ${name}`);
    return data;
  },
  rmSync: (name) => localStorage.removeItem(KEY + name),
  list: () => Object.keys(localStorage).filter((k) => k.startsWith(KEY)).map((k) => k.slice(KEY.length)),
};
