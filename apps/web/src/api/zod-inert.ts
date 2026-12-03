/**
 * Stand-in for `zod` in the real (non-mock) web bundle.
 *
 * `@moonpie/shared` is the contract in code: constants, route names, types and the zod schemas the server validates
 * with. The web UI needs the first three; the schemas are only run by the server and by the in-app mock. Bundling
 * zod for them cost ~250 kB of the first load, so `vite.config.ts` aliases `zod` to this file unless `VITE_MOCK=1`.
 * Building a schema is a no-op here; USING one (`parse`, `safeParse`, ...) throws, so a mistake is loud.
 * `test/bundle/no-zod.test.ts` fails when non-mock code imports a schema value.
 */
const RUNNERS = new Set(['parse', 'safeParse', 'parseAsync', 'safeParseAsync', 'decode', 'encode', 'safeDecode', 'safeEncode']);

function inert(): unknown {
  const target = function inertSchema() {};
  const proxy: unknown = new Proxy(target, {
    get(_t, key) {
      if (typeof key === 'symbol') return undefined;
      if (key === 'then') return undefined;
      if (RUNNERS.has(key)) {
        return () => {
          throw new Error(`zod is not part of this bundle: a schema's ${key}() was called outside the mock (see src/api/zod-inert.ts)`);
        };
      }
      return proxy;
    },
    apply: () => proxy,
    construct: () => proxy as object,
  });
  return proxy;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const z: any = inert();
export default z;
