// 内存版 chrome.storage.local
export function fakeStorage() {
  const data: Record<string, any> = {};
  return {
    get: async (k: string | string[] | null) => {
      const keys = k === null ? Object.keys(data) : Array.isArray(k) ? k : [k];
      return Object.fromEntries(keys.filter(x => x in data).map(x => [x, data[x]]));
    },
    set: async (obj: Record<string, any>) => { Object.assign(data, obj); },
    remove: async (k: string | string[]) => {
      for (const x of Array.isArray(k) ? k : [k]) delete data[x];
    },
    _data: data,
  };
}
