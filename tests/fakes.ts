// 内存版 chrome.storage.local
export function fakeStorage() {
  const data: Record<string, any> = {};
  return {
    get: async (k: string | string[]) => {
      const keys = Array.isArray(k) ? k : [k];
      return Object.fromEntries(keys.filter(x => x in data).map(x => [x, data[x]]));
    },
    set: async (obj: Record<string, any>) => { Object.assign(data, obj); },
    _data: data,
  };
}
